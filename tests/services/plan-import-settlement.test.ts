import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "~/db/client";
import { account, cronState, fund, fundNav, holding, orders, shareLot, transactions, user } from "~/db/schema";
import { DEFAULT_REDEEM_TIERS } from "~/domain/redeem";
import { placePlanBuys } from "~/services/plan-import";
import { failOrder, settlePendingOrders } from "~/services/settle";
import { amendOrder } from "~/services/trade";

const db = getDb(env.DB);
const NOW = new Date("2026-12-03T12:35:00Z");
const PERIOD = "2026-12-03";
const INITIAL = 1_000_000;
let userId: number;

beforeEach(async () => {
  await db.batch([
    db.delete(transactions),
    db.delete(shareLot),
    db.delete(holding),
    db.delete(orders),
    db.delete(account),
    db.delete(user),
    db.delete(fundNav),
    db.delete(fund),
    db.delete(cronState),
  ]);
  const [person] = await db.insert(user).values({
    username: "plan-settlement",
    passwordHash: "test",
    salt: "test",
    createdAt: NOW.getTime(),
  }).returning();
  userId = person.id;
  await db.batch([
    db.insert(account).values({ userId, cash: INITIAL, initialCash: INITIAL, createdAt: NOW.getTime() }),
    db.insert(transactions).values({ userId, type: "init", amount: INITIAL, balance: INITIAL, createdAt: NOW.getTime() }),
    db.insert(fund).values({ code: "000001", name: "测试基金", purchaseRate: 0, redeemTiers: DEFAULT_REDEEM_TIERS, updatedAt: NOW.getTime() }),
    db.insert(fundNav).values({ fundCode: "000001", navDate: PERIOD, unitNav: 10_000 }),
  ]);
});

/** 账务断言从流水重算，不接受只看订单状态的假成功。 */
async function expectLedger(cash: number) {
  const [acc] = await db.select().from(account);
  const txs = await db.select().from(transactions);
  expect(acc.cash).toBe(cash);
  expect(txs.reduce((sum, tx) => sum + tx.amount, 0)).toBe(cash);
}

/** 重现旧版原子导入：订单与现金均已落库，只有冻结流水缺 order_id。 */
async function legacyImport(amounts: number[]) {
  const rows = [];
  let balance = (await db.select().from(account))[0].cash;
  const createdAt = new Date(`${PERIOD}T13:30:00+08:00`).getTime();
  for (const [index, amount] of amounts.entries()) {
    const [row] = await db.insert(orders).values({
      userId,
      fundCode: "000001",
      side: "buy",
      status: "pending",
      amount,
      placeDate: PERIOD,
      confirmDate: PERIOD,
      createdAt,
    }).returning();
    rows.push(row);
    balance -= amount;
    await db.insert(transactions).values({
      userId,
      type: "buy",
      amount: -amount,
      balance,
      orderId: null,
      createdAt,
      note: `计划导入 ${PERIOD} 第 ${index + 1}/${amounts.length} 笔：申购 测试基金（000001），待 ${PERIOD} 确认`,
    });
  }
  await db.update(account).set({ cash: balance }).where(eq(account.userId, userId));
  return rows;
}

/** 直接重跑实际迁移语句，验证旧数据修复及幂等；未添加迁移时维持原样以复现红灯。 */
async function backfillLegacyFreezes() {
  for (const migration of env.TEST_MIGRATIONS.filter(item => item.name.startsWith("0011_")))
    await env.DB.batch(migration.queries.map((query: string) => env.DB.prepare(query)));
}

describe("计划导入与严格冻结撮合的兼容", () => {
  it("同批重复基金的每条冻结关联自己的订单，均可确认", async () => {
    await placePlanBuys(db, env, {
      userId,
      periodDate: PERIOD,
      items: [
        { fundCode: "000001", amountCents: 10_000 },
        { fundCode: "000001", amountCents: 20_000 },
        { fundCode: "000001", amountCents: 10_000 },
      ],
    });
    const result = await settlePendingOrders(db, env, NOW);
    expect(result.confirmed).toBe(3);
    const pending = await db.select().from(orders);
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy"));
    expect(freezes.map(tx => tx.orderId)).toEqual(pending.map(order => order.id));
    expect((await db.select().from(holding))[0].totalCost).toBe(40_000);
    await expectLedger(INITIAL - 40_000);
  });

  it("新导入改单后按净冻结金额确认，失败退款也只退一次", async () => {
    await placePlanBuys(db, env, {
      userId,
      periodDate: PERIOD,
      items: [{ fundCode: "000001", amountCents: 10_000 }, { fundCode: "000001", amountCents: 20_000 }],
    });
    const rows = await db.select().from(orders);
    await amendOrder(db, userId, rows[0].id, { amountCents: 7_000 }, NOW);
    const refund = rows[1];
    expect(await failOrder(db, refund, "业务失败", NOW)).toBe(true);
    expect(await failOrder(db, refund, "业务失败", NOW)).toBe(false);
    expect((await settlePendingOrders(db, env, NOW)).confirmed).toBe(1);
    expect((await db.select().from(holding))[0].totalCost).toBe(7_000);
    await expectLedger(INITIAL - 7_000);
  });

  it("历史同组重复导入按原始金额及顺序恢复关联，改单后仍可确认", async () => {
    const rows = await legacyImport([10_000, 10_000]);
    await amendOrder(db, userId, rows[0].id, { amountCents: 7_000 }, NOW);
    await backfillLegacyFreezes();
    await backfillLegacyFreezes();
    const result = await settlePendingOrders(db, env, NOW);
    expect(result.confirmed).toBe(2);
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy"));
    expect(freezes.map(tx => tx.orderId)).toEqual(rows.map(order => order.id));
    expect((await db.select().from(holding))[0].totalCost).toBe(17_000);
    await expectLedger(INITIAL - 17_000);
  });

  it("历史冻结回填后可原子退款，重复退款不增加现金", async () => {
    const [row] = await legacyImport([20_000]);
    await backfillLegacyFreezes();
    expect(await failOrder(db, row, "业务失败", NOW)).toBe(true);
    expect(await failOrder(db, row, "业务失败", NOW)).toBe(false);
    await expectLedger(INITIAL);
  });

  it("同组已确认旧单参与排名，只有待确认旧单回填，重复迁移不换绑", async () => {
    const rows = await legacyImport([10_000, 10_000]);
    await db.batch([
      db.update(orders).set({ status: "confirmed", dealNav: 10_000, dealShares: 1_000_000, dealAmount: 10_000, fee: 0 }).where(eq(orders.id, rows[0].id)),
      db.insert(shareLot).values({ userId, fundCode: "000001", shares: 1_000_000, cost: 10_000, confirmDate: PERIOD, orderId: rows[0].id }),
      db.insert(holding).values({ userId, fundCode: "000001", totalShares: 1_000_000, totalCost: 10_000 }),
    ]);
    await backfillLegacyFreezes();
    await backfillLegacyFreezes();
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy"));
    expect(freezes.map(tx => tx.orderId)).toEqual([null, rows[1].id]);
    expect((await settlePendingOrders(db, env, NOW)).confirmed).toBe(1);
    expect((await db.select().from(holding))[0].totalCost).toBe(20_000);
    await expectLedger(INITIAL - 20_000);
  });

  it("同组已关联新导入不会挤占旧单的历史冻结", async () => {
    const [legacy] = await legacyImport([10_000]);
    await placePlanBuys(db, env, {
      userId,
      periodDate: PERIOD,
      items: [{ fundCode: "000001", amountCents: 10_000 }],
    });
    await backfillLegacyFreezes();
    const rows = await db.select().from(orders);
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy"));
    expect(freezes.map(tx => tx.orderId)).toEqual([legacy.id, rows[1].id]);
    expect((await settlePendingOrders(db, env, NOW)).confirmed).toBe(2);
    await expectLedger(INITIAL - 20_000);
  });

  it("无法证明归属的历史冻结保持空关联，不按同额猜配", async () => {
    await legacyImport([10_000, 10_000]);
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy"));
    // 数量不等且另一行备注不符合导入模板，两张订单均不能被猜配。
    await db.update(transactions).set({ note: "普通申购同额流水" }).where(eq(transactions.id, freezes[1].id));
    await backfillLegacyFreezes();
    expect((await db.select().from(transactions)).filter(tx => tx.type === "buy").every(tx => tx.orderId === null)).toBe(true);
    expect((await settlePendingOrders(db, env, NOW)).confirmed).toBe(0);
    await expectLedger(INITIAL - 20_000);
  });
});
