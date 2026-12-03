import type { Db } from "~/db/client";
import { env } from "cloudflare:test";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDb } from "~/db/client";
import { account, cronState, fund, fundNav, holding, orders, shareLot, transactions, user } from "~/db/schema";
import { DEFAULT_REDEEM_TIERS } from "~/domain/redeem";
import { cashDelta, cashNow } from "~/services/cash";
import { failOrder, settleBuyOrder, settlePendingOrders, settleSellOrder } from "~/services/settle";

const NOW = new Date("2026-12-03T12:35:00Z");
let userId: number;

/** 在真实 D1 外层数实际调用，不能只信服务自己返回的 queries。 */
function limitedDb(limit: number) {
  let calls = 0;
  const native = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const count = () => {
    if (++calls > limit)
      throw new Error("D1 query limit exceeded");
  };
  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    const proxy = new Proxy(statement, {
      get(target, key) {
        if (key === "bind")
          return (...values: unknown[]) => wrap(target.bind(...values));
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function")
          return value;
        return (...args: unknown[]) => {
          if (["all", "first", "raw", "run"].includes(String(key)))
            count();
          return Reflect.apply(value, target, args);
        };
      },
    });
    native.set(proxy, statement);
    return proxy;
  }
  const client = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare")
        return (query: string) => wrap(target.prepare(query));
      if (key === "batch") {
        return (statements: D1PreparedStatement[]) => {
          count();
          return target.batch(statements.map(statement => native.get(statement) ?? statement));
        };
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: getDb(client), calls: () => calls };
}

/** 在真实 SQLite 上注入事务中途失败，验证整个订单会回滚。 */
async function abortWrite(table: string) {
  // table 只来自本文件的固定常量，不能接受任何用户输入。
  await env.DB.prepare(`CREATE TRIGGER reject_settlement BEFORE INSERT ON ${table}
    BEGIN SELECT RAISE(ABORT, 'injected D1 write failure'); END`).run();
}

async function buy(db: Db, amount = 10_000) {
  const [row] = await db.insert(orders).values({
    userId,
    fundCode: "000001",
    side: "buy",
    amount,
    placeDate: "2026-12-03",
    confirmDate: "2026-12-03",
    createdAt: NOW.getTime(),
  }).returning();
  await db.batch([
    db.update(account).set({ cash: cashDelta(-amount) }).where(eq(account.userId, userId)),
    db.insert(transactions).values({ userId, type: "buy", amount: -amount, balance: cashNow(userId), orderId: row.id, createdAt: NOW.getTime() }),
  ]);
  return row;
}

async function sell(db: Db, shares = 2_000_000) {
  const [row] = await db.insert(orders).values({
    userId,
    fundCode: "000001",
    side: "sell",
    shares,
    placeDate: "2026-12-03",
    confirmDate: "2026-12-03",
    createdAt: NOW.getTime(),
  }).returning();
  return row;
}

async function seedHolding(db: Db) {
  await db.batch([
    db.insert(holding).values({ userId, fundCode: "000001", totalShares: 10_000_000, totalCost: 100_000 }),
    db.insert(shareLot).values({ userId, fundCode: "000001", shares: 10_000_000, cost: 100_000, confirmDate: "2026-11-01" }),
  ]);
}

/** 连订单 token、批次成本、版本号和每笔余额一起比较，不能只数批次数量。 */
async function settlementSnapshot(db: Db) {
  const [orderRows, lots, holdings, accounts, ledger] = await db.batch([
    db.select().from(orders).orderBy(asc(orders.id)),
    db.select().from(shareLot).orderBy(asc(shareLot.id)),
    db.select().from(holding).orderBy(asc(holding.userId), asc(holding.fundCode)),
    db.select().from(account).orderBy(asc(account.userId)),
    db.select().from(transactions).orderBy(asc(transactions.id)),
  ]);
  return { orderRows, lots, holdings, accounts, ledger };
}

beforeEach(async () => {
  await env.DB.exec("DROP TRIGGER IF EXISTS reject_settlement");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM transactions"),
    env.DB.prepare("DELETE FROM share_lot"),
    env.DB.prepare("DELETE FROM holding"),
    env.DB.prepare("DELETE FROM orders"),
    env.DB.prepare("DELETE FROM account"),
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM fund_nav"),
    env.DB.prepare("DELETE FROM fund"),
    env.DB.prepare("DELETE FROM cron_state"),
  ]);
  const db = getDb(env.DB);
  const [u] = await db.insert(user).values({ username: "settle-safety", passwordHash: "test", salt: "test", createdAt: NOW.getTime() }).returning();
  userId = u.id;
  await db.batch([
    db.insert(account).values({ userId, cash: 1_000_000, initialCash: 1_000_000, createdAt: NOW.getTime() }),
    db.insert(transactions).values({ userId, type: "init", amount: 1_000_000, balance: 1_000_000, createdAt: NOW.getTime() }),
    db.insert(fund).values({ code: "000001", name: "测试基金", purchaseRate: 0, redeemTiers: DEFAULT_REDEEM_TIERS, updatedAt: NOW.getTime() }),
    db.insert(fundNav).values({ fundCode: "000001", navDate: "2026-12-03", unitNav: 10_000 }),
  ]);
});

afterEach(async () => {
  await env.DB.exec("DROP TRIGGER IF EXISTS reject_settlement");
});

describe("撮合的事务与恢复", () => {
  it("买单资产写入失败，订单状态一起回滚，下一轮能重试", async () => {
    const db = getDb(env.DB);
    const row = await buy(db);
    await abortWrite("share_lot");
    await expect(settleBuyOrder(db, row, 10_000, NOW)).rejects.toThrow();
    expect((await db.select().from(orders))[0].status).toBe("pending");
    expect(await db.select().from(holding)).toHaveLength(0);
    expect(await db.select().from(shareLot)).toHaveLength(0);
    await env.DB.exec("DROP TRIGGER reject_settlement");
    expect(await settleBuyOrder(db, row, 10_000, NOW)).toBe(true);
    expect(await settleBuyOrder(db, row, 10_000, NOW)).toBe(false);
    expect(await db.select().from(shareLot)).toHaveLength(1);
  });

  it("卖单流水写入失败，状态、批次、持仓、现金全部回滚", async () => {
    const db = getDb(env.DB);
    await seedHolding(db);
    const row = await sell(db);
    await abortWrite("transactions");
    await expect(settleSellOrder(db, row, 10_000, NOW)).rejects.toThrow();
    expect((await db.select().from(orders))[0].status).toBe("pending");
    expect((await db.select().from(holding))[0].totalShares).toBe(10_000_000);
    expect((await db.select().from(shareLot))[0].shares).toBe(10_000_000);
    expect((await db.select().from(account))[0].cash).toBe(1_000_000);
    await env.DB.exec("DROP TRIGGER reject_settlement");
    expect(await settleSellOrder(db, row, 10_000, NOW)).toBe(true);
  });

  it("失败退款也原子提交，退款失败时订单保持 pending", async () => {
    const db = getDb(env.DB);
    const row = await buy(db);
    await abortWrite("transactions");
    await expect(failOrder(db, row, "无效金额", NOW)).rejects.toThrow();
    expect((await db.select().from(orders))[0].status).toBe("pending");
    expect((await db.select().from(account))[0].cash).toBe(990_000);
    await env.DB.exec("DROP TRIGGER reject_settlement");
    expect(await failOrder(db, row, "无效金额", NOW)).toBe(true);
    expect(await failOrder(db, row, "无效金额", NOW)).toBe(false);
    expect((await db.select().from(account))[0].cash).toBe(1_000_000);
  });

  it("D1 技术故障只延后，不判业务失败、不退款", async () => {
    const db = getDb(env.DB);
    await buy(db);
    await abortWrite("share_lot");
    const result = await settlePendingOrders(db, env, NOW);
    expect(result.failed).toBe(0);
    expect(result.errors).toBe(1);
    expect((await db.select().from(orders))[0].status).toBe("pending");
    expect((await db.select().from(account))[0].cash).toBe(990_000);
  });

  it("不同买单并发累加同一持仓，不丢份额且不重复成交", async () => {
    const db = getDb(env.DB);
    const first = await buy(db);
    const second = await buy(db, 20_000);
    expect(await Promise.all([
      settleBuyOrder(db, first, 10_000, NOW),
      settleBuyOrder(db, second, 10_000, NOW),
    ])).toEqual([true, true]);
    const h = (await db.select().from(holding))[0];
    const lots = await db.select().from(shareLot);
    expect(h.totalShares).toBe(3_000_000);
    expect(h.totalCost).toBe(30_000);
    expect(lots.reduce((sum, lot) => sum + lot.shares, 0)).toBe(h.totalShares);
  });

  it("不同卖单重叠时过期批次快照让路，下一轮按新批次成交", async () => {
    const db = getDb(env.DB);
    await seedHolding(db);
    const first = await sell(db);
    const second = await sell(db);
    await Promise.all([settleSellOrder(db, first, 10_000, NOW), settleSellOrder(db, second, 10_000, NOW)]);
    await settlePendingOrders(db, env, NOW);
    expect((await db.select().from(orders)).every(o => o.status === "confirmed")).toBe(true);
    expect((await db.select().from(holding))[0].totalShares).toBe(6_000_000);
    expect((await db.select().from(shareLot))[0].shares).toBe(6_000_000);
    const tx = await db.select().from(transactions);
    expect(tx.filter(t => t.type === "sell")).toHaveLength(2);
  });

  it.each(["缺净值", "轮转游标"])("旧卖单因%s延后时，同持仓晚卖单不能抢走旧批次", async (reason) => {
    const db = getDb(env.DB);
    await seedHolding(db);
    const first = await sell(db, 10_000_000);
    await db.update(orders).set({ confirmDate: "2026-12-01" }).where(eq(orders.id, first.id));
    const laterBuy = await buy(db);
    await db.update(orders).set({ confirmDate: "2026-12-02" }).where(eq(orders.id, laterBuy.id));
    const laterSell = await sell(db, 1_000_000);
    await db.insert(fundNav).values({ fundCode: "000001", navDate: "2026-12-02", unitNav: 10_000 });
    if (reason === "轮转游标") {
      await db.insert(fundNav).values({ fundCode: "000001", navDate: "2026-12-01", unitNav: 10_000 });
      await db.insert(cronState).values({ job: "settle", cursor: `2026-12-01:${first.id}` });
    }

    // 买单仍可成交；晚卖单须等待同持仓更早卖单，不能按游标抢跑。
    const firstRound = await settlePendingOrders(db, env, NOW, { maxOrders: 2 });
    expect(firstRound.confirmed).toBe(1);
    expect((await db.query.orders.findFirst({ where: eq(orders.id, laterSell.id) }))!.status).toBe("pending");
    expect((await db.select().from(shareLot)).find(lot => lot.confirmDate === "2026-11-01")!.shares).toBe(10_000_000);

    if (reason === "缺净值")
      await db.insert(fundNav).values({ fundCode: "000001", navDate: "2026-12-01", unitNav: 10_000 });
    const secondRound = await settlePendingOrders(db, env, NOW);
    expect(secondRound.confirmed).toBe(2);
    const settled = await db.select().from(orders);
    expect(settled.find(order => order.id === first.id)!.fee).toBe(500);
    expect(settled.find(order => order.id === laterSell.id)!.fee).toBe(150);
    expect(settled.every(order => order.status === "confirmed")).toBe(true);
    expect(await db.select().from(shareLot)).toHaveLength(0);
    expect((await db.select().from(holding))[0]).toMatchObject({ totalShares: 0, totalCost: 0 });
    const ledger = await db.select().from(transactions);
    expect((await db.select().from(account))[0].cash).toBe(ledger.reduce((sum, tx) => sum + tx.amount, 0));
  });

  it("旧卖单缺少确认日内的批次时保持 pending，不能赎回未来批次", async () => {
    const db = getDb(env.DB);
    await seedHolding(db);
    await db.update(shareLot).set({ confirmDate: "2026-12-03" });
    const row = await sell(db);
    await db.update(orders).set({ confirmDate: "2026-12-02" }).where(eq(orders.id, row.id));
    await db.insert(fundNav).values({ fundCode: "000001", navDate: "2026-12-02", unitNav: 10_000 });
    const before = await settlementSnapshot(db);
    const result = await settlePendingOrders(db, env, NOW);
    expect(result.confirmed).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.errors).toBe(1);
    expect(await settlementSnapshot(db)).toEqual(before);
  });

  it("另一轮已成交的未尝试订单不计入本轮 deferred", async () => {
    const db = getDb(env.DB);
    await buy(db);
    const other = await buy(db);
    let raced = false;
    const concurrentDb = getDb(new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const result = await target.batch(statements);
            if (!raced && statements.length >= 3) {
              raced = true;
              await settleBuyOrder(db, other, 10_000, NOW);
            }
            return result;
          };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }));
    const result = await settlePendingOrders(concurrentDb, env, NOW, { maxOrders: 1 });
    expect(raced).toBe(true);
    expect(result.confirmed).toBe(1);
    expect(result.remaining).toBe(0);
    expect(result.deferred).toBe(0);
    expect((await db.select().from(orders)).every(order => order.status === "confirmed")).toBe(true);
  });

  it("小轮限额只处理一部分，有净值的后续订单不会被缺净值订单堵住", async () => {
    const db = getDb(env.DB);
    for (let i = 0; i < 8; i++) {
      const row = await buy(db);
      if (i < 3)
        await db.update(orders).set({ confirmDate: "2026-12-02" }).where(eq(orders.id, row.id));
    }
    const first = await settlePendingOrders(db, env, NOW, { maxQueries: 8, maxOrders: 2 });
    expect(first.confirmed).toBe(2);
    expect(first.queries).toBeLessThanOrEqual(8);
    expect(first.remaining).toBe(6);
    expect(first.deferred).toBeGreaterThan(0);
    const second = await settlePendingOrders(db, env, NOW, { maxQueries: 8, maxOrders: 2 });
    expect(second.confirmed).toBe(2);
    expect(second.remaining).toBe(4);
    expect(await db.select().from(cronState)).toHaveLength(1);
  });

  it("同轮买入后赎回按更新后的批次撮合，现金与流水保持一致", async () => {
    const db = getDb(env.DB);
    await buy(db, 20_000);
    await sell(db, 1_000_000);
    const result = await settlePendingOrders(db, env, NOW);
    expect(result.confirmed).toBe(2);
    const h = (await db.select().from(holding))[0];
    const lots = await db.select().from(shareLot);
    expect(h.totalShares).toBe(1_000_000);
    expect(h.totalCost).toBe(10_000);
    expect(lots.reduce((sum, lot) => sum + lot.shares, 0)).toBe(h.totalShares);
    const tx = await db.select().from(transactions);
    expect((await db.select().from(account))[0].cash).toBe(tx.reduce((sum, row) => sum + row.amount, 0));
  });

  it("实际 D1 调用不越过小轮额度，积压可连续多轮清空", async () => {
    const db = getDb(env.DB);
    for (let i = 0; i < 12; i++)
      await buy(db);
    let confirmed = 0;
    for (let round = 0; round < 6; round++) {
      const metered = limitedDb(8);
      const result = await settlePendingOrders(metered.db, env, NOW, { maxQueries: 8 });
      expect(result.errors).toBe(0);
      expect(result.queries).toBe(metered.calls());
      expect(metered.calls()).toBeLessThanOrEqual(8);
      confirmed += result.confirmed;
      if (!result.remaining)
        break;
    }
    expect(confirmed).toBe(12);
    expect((await db.select().from(orders)).every(order => order.status === "confirmed")).toBe(true);
  });

  it("补扫冻结与预加载批次也计入预算，最小 8 次调用仍能撮合卖单", async () => {
    const db = getDb(env.DB);
    await seedHolding(db);
    await sell(db);
    const metered = limitedDb(8);
    const result = await settlePendingOrders(metered.db, env, NOW, { maxQueries: 8 });
    expect(result.confirmed).toBe(1);
    expect(result.errors).toBe(0);
    expect(result.queries).toBe(metered.calls());
    expect(metered.calls()).toBeLessThanOrEqual(8);
  });

  it("赎回跨过 120 个批次仍是一次原子提交，末尾失败能全部回滚", async () => {
    const db = getDb(env.DB);
    await db.insert(holding).values({ userId, fundCode: "000001", totalShares: 12_000_000, totalCost: 120_000 });
    for (let i = 0; i < 120; i++) {
      await db.insert(shareLot).values({ userId, fundCode: "000001", shares: 100_000, cost: 1_000, confirmDate: "2026-11-01" });
    }
    const row = await sell(db, 12_000_000);
    const before = await settlementSnapshot(db);
    await abortWrite("transactions");
    await expect(settleSellOrder(db, row, 10_000, NOW)).rejects.toThrow();
    expect(await settlementSnapshot(db)).toEqual(before);
    await env.DB.exec("DROP TRIGGER reject_settlement");
    expect(await settleSellOrder(db, row, 10_000, NOW)).toBe(true);
    expect(await db.select().from(shareLot)).toHaveLength(0);
    expect((await db.select().from(holding))[0].totalShares).toBe(0);
  });
});
