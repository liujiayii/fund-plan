import { env } from "cloudflare:test";
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "~/db/client";
import { account, cronState, fund, fundNav, holding, orders, shareLot, transactions, user } from "~/db/schema";
import { DEFAULT_REDEEM_TIERS } from "~/domain/redeem";
import { placePlanBuys } from "~/services/plan-import";
import { backfillLegacyPlanFreezes } from "~/services/plan-import-backfill";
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
async function runPredeployMigration() {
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
    const pending = await db.select().from(orders).orderBy(asc(orders.id));
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy")).orderBy(asc(transactions.id));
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
    const rows = await db.select().from(orders).orderBy(asc(orders.id));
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
    // 重现旧版已经完成的改单；新版入口会先校验冻结关联，不应为造历史状态放松守卫。
    await db.batch([
      db.update(orders).set({ amount: 7_000 }).where(eq(orders.id, rows[0].id)),
      db.update(account).set({ cash: INITIAL - 17_000 }).where(eq(account.userId, userId)),
      db.insert(transactions).values({ userId, type: "amend", amount: 3_000, balance: INITIAL - 17_000, orderId: rows[0].id, note: "改单：申购 测试基金（000001） 100.00 元 → 70.00 元", createdAt: NOW.getTime() }),
    ]);
    await runPredeployMigration();
    // 预部署仅认未改单，同组数量不齐时整组留待新版的安全补扫。
    expect((await db.select().from(transactions)).filter(tx => tx.type === "buy").every(tx => tx.orderId === null)).toBe(true);
    expect(await backfillLegacyPlanFreezes(db)).toBe(2);
    expect(await backfillLegacyPlanFreezes(db)).toBe(0);
    const result = await settlePendingOrders(db, env, NOW);
    expect(result.confirmed).toBe(2);
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy")).orderBy(asc(transactions.id));
    expect(freezes.map(tx => tx.orderId)).toEqual(rows.map(order => order.id));
    expect((await db.select().from(holding))[0].totalCost).toBe(17_000);
    await expectLedger(INITIAL - 17_000);
  });

  it("预部署迁移不在旧版两笔改单中间态把原始冻结交叉绑定", async () => {
    const rows = await legacyImport([10_000, 13_000]);
    // 旧版先记差额流水、后改委托；这两个中间态会让 current + Σamend 恰好互换。
    await db.insert(transactions).values([
      { userId, type: "amend", amount: 3_000, balance: INITIAL - 20_000, orderId: rows[0].id, note: "改单：申购 测试基金（000001） 100.00 元 → 70.00 元", createdAt: NOW.getTime() },
      { userId, type: "amend", amount: -3_000, balance: INITIAL - 23_000, orderId: rows[1].id, note: "改单：申购 测试基金（000001） 130.00 元 → 160.00 元", createdAt: NOW.getTime() },
    ]);
    await runPredeployMigration();
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy")).orderBy(asc(transactions.id));
    expect(freezes.map(tx => tx.orderId)).toEqual([null, null]);
    await expectLedger(INITIAL - 23_000);
  });

  it("周期补扫在旧版改单中间态等待，订单更新完成后按不可变原额恢复", async () => {
    const rows = await legacyImport([10_000, 13_000]);
    await db.insert(transactions).values([
      { userId, type: "amend", amount: 3_000, balance: INITIAL - 20_000, orderId: rows[0].id, note: "改单：申购 测试基金（000001） 100.00 元 → 70.00 元", createdAt: NOW.getTime() },
      { userId, type: "amend", amount: -3_000, balance: INITIAL - 23_000, orderId: rows[1].id, note: "改单：申购 测试基金（000001） 130.00 元 → 160.00 元", createdAt: NOW.getTime() },
    ]);
    expect(await backfillLegacyPlanFreezes(db)).toBe(0);
    await db.batch([
      db.update(orders).set({ amount: 7_000 }).where(eq(orders.id, rows[0].id)),
      db.update(orders).set({ amount: 16_000 }).where(eq(orders.id, rows[1].id)),
    ]);
    expect(await backfillLegacyPlanFreezes(db)).toBe(2);
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy")).orderBy(asc(transactions.id));
    expect(freezes.map(tx => tx.orderId)).toEqual(rows.map(order => order.id));
    expect((await settlePendingOrders(db, env, NOW)).confirmed).toBe(2);
    await expectLedger(INITIAL - 23_000);
  });

  it("旧请求在预部署迁移之后完成导入，后续周期仍会补齐关联", async () => {
    await runPredeployMigration();
    const [row] = await legacyImport([10_000]);
    expect(await backfillLegacyPlanFreezes(db)).toBe(1);
    expect(await backfillLegacyPlanFreezes(db)).toBe(0);
    const [freeze] = await db.select().from(transactions).where(eq(transactions.type, "buy"));
    expect(freeze.orderId).toBe(row.id);
    expect((await settlePendingOrders(db, env, NOW)).confirmed).toBe(1);
    await expectLedger(INITIAL - 10_000);
  });

  it("首笔改单备注按整数分精确校验带小数的原额", async () => {
    const [row] = await legacyImport([10_001]);
    await db.batch([
      db.update(orders).set({ amount: 7_002 }).where(eq(orders.id, row.id)),
      db.update(account).set({ cash: INITIAL - 7_002 }).where(eq(account.userId, userId)),
      db.insert(transactions).values({ userId, type: "amend", amount: 2_999, balance: INITIAL - 7_002, orderId: row.id, note: "改单：申购 测试基金（000001） 100.01 元 → 70.02 元", createdAt: NOW.getTime() }),
    ]);
    expect(await backfillLegacyPlanFreezes(db)).toBe(1);
    expect((await settlePendingOrders(db, env, NOW)).confirmed).toBe(1);
    expect((await db.select().from(holding))[0].totalCost).toBe(7_002);
    await expectLedger(INITIAL - 7_002);
  });

  it("首笔改单的金额文本不规范或与原额矛盾时不猜测归属", async () => {
    const rows = await legacyImport([10_000, 13_000]);
    await db.batch([
      db.update(orders).set({ amount: 7_000 }).where(eq(orders.id, rows[0].id)),
      db.update(orders).set({ amount: 16_000 }).where(eq(orders.id, rows[1].id)),
      db.insert(transactions).values([
        { userId, type: "amend", amount: 3_000, balance: INITIAL - 20_000, orderId: rows[0].id, note: "改单：申购 测试基金（000001） 1e2 元 → 70.00 元", createdAt: NOW.getTime() },
        { userId, type: "amend", amount: -3_000, balance: INITIAL - 23_000, orderId: rows[1].id, note: "改单：申购 测试基金（000001） 140.00 元 → 170.00 元", createdAt: NOW.getTime() },
      ]),
    ]);
    expect(await backfillLegacyPlanFreezes(db)).toBe(0);
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy"));
    expect(freezes.every(tx => tx.orderId === null)).toBe(true);
    await expectLedger(INITIAL - 23_000);
  });

  it("历史冻结回填后可原子退款，重复退款不增加现金", async () => {
    const [row] = await legacyImport([20_000]);
    await runPredeployMigration();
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
    await runPredeployMigration();
    await backfillLegacyPlanFreezes(db);
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy")).orderBy(asc(transactions.id));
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
    await runPredeployMigration();
    const rows = await db.select().from(orders).orderBy(asc(orders.id));
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy")).orderBy(asc(transactions.id));
    expect(freezes.map(tx => tx.orderId)).toEqual([legacy.id, rows[1].id]);
    expect((await settlePendingOrders(db, env, NOW)).confirmed).toBe(2);
    await expectLedger(INITIAL - 20_000);
  });

  it("无法证明归属的历史冻结保持空关联，不按同额猜配", async () => {
    await legacyImport([10_000, 10_000]);
    const freezes = await db.select().from(transactions).where(eq(transactions.type, "buy")).orderBy(asc(transactions.id));
    // 数量不等且另一行备注不符合导入模板，两张订单均不能被猜配。
    await db.update(transactions).set({ note: "普通申购同额流水" }).where(eq(transactions.id, freezes[1].id));
    await runPredeployMigration();
    await backfillLegacyPlanFreezes(db);
    expect((await db.select().from(transactions)).filter(tx => tx.type === "buy").every(tx => tx.orderId === null)).toBe(true);
    expect((await settlePendingOrders(db, env, NOW)).confirmed).toBe(0);
    await expectLedger(INITIAL - 20_000);
  });
});
