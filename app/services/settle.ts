import type { SQL } from "drizzle-orm";
import type { Db } from "~/db/client";
import type { FundRow, HoldingRow, OrderRow, ShareLotRow } from "~/db/schema";
import { and, asc, eq, getTableColumns, inArray, lte, sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { cronState, fund, fundNav, holding, orders, shareLot } from "~/db/schema";
import { calcPurchase } from "~/domain/purchase";
import { calcRedeem, DEFAULT_REDEEM_TIERS } from "~/domain/redeem";
import { toBeijing } from "~/domain/trading-calendar";
import { cashDelta, cashNow } from "./cash";
import { backfillLegacyPlanFreezes } from "./plan-import-backfill";

// 保留旧导出入口，现有消费方不必跟随同步职责拆分一起迁移。
export { NAV_SYNC_BUDGET_MS, syncNav } from "./nav-sync";
export type { SyncNavResult } from "./nav-sync";

/** 每轮留出余量给调度层；D1 batch 按一次调用计算额度，不能靠 try/catch 重置。 */
export const SETTLE_MAX_QUERIES = 40;
/** 到点停止发起下一笔撮合；已发出的原子 batch 必须完整提交或回滚。 */
export const SETTLE_BUDGET_MS = 4 * 60 * 1000;

export interface SettleResult {
  confirmed: number;
  /** 缺净值或被其他撤单/改单/撮合抢先的订单。 */
  skipped: number;
  failed: number;
  /** 技术错误保持 pending，下次可重试，与明确业务失败分开报数。 */
  errors: number;
  /** 有净值但因本轮时间/查询数/条数限制尚未尝试的订单。 */
  deferred: number;
  remaining: number;
  queries: number;
}

export interface SettleOptions {
  maxQueries?: number;
  maxOrders?: number;
  budgetMs?: number;
}

class QueryBudget {
  used = 0;
  constructor(readonly limit: number) {}
  take() {
    if (this.used >= this.limit)
      throw new Error("撮合 D1 调用预算已用完");
    this.used++;
  }
}

/** 仅明确的非法委托可进入 failed；D1、数据不一致、网络等异常不能终止订单。 */
class InvalidOrderError extends Error {}

interface PositionSnapshot {
  holding: HoldingRow | null;
  lots: ShareLotRow[];
}

interface SettlementContext {
  fund: FundRow | null;
  position?: PositionSnapshot;
  budget: QueryBudget;
}

const positionKey = (userId: number, code: string) => `${userId}:${code}`;

/** 元数据与资产按小轮预加载，避免对每张委托重复查同一只基金/同一持仓。 */
async function loadPositions(db: Db, page: OrderRow[], budget: QueryBudget) {
  const positions = new Map<string, PositionSnapshot>();
  for (const order of page)
    positions.set(positionKey(order.userId, order.fundCode), { holding: null, lots: [] });
  if (!page.some(order => order.side === "sell"))
    return positions;

  // 从最多 100 个订单定位唯一持仓键，再沿 (user_id, fund_code) 索引取资产。
  // 不能以 share_lot 为外表写相关 EXISTS，那会扫描全站所有批次。
  const selected = db.selectDistinct({ userId: orders.userId, fundCode: orders.fundCode })
    .from(orders)
    .where(inArray(orders.id, page.map(order => order.id)))
    .as("selected_positions");
  budget.take();
  const holdings = await db.select(getTableColumns(holding)).from(selected).innerJoin(holding, and(eq(holding.userId, selected.userId), eq(holding.fundCode, selected.fundCode)));
  budget.take();
  const lots = await db.select(getTableColumns(shareLot)).from(selected).innerJoin(shareLot, and(eq(shareLot.userId, selected.userId), eq(shareLot.fundCode, selected.fundCode))).orderBy(asc(shareLot.confirmDate), asc(shareLot.id));
  for (const h of holdings) {
    const snapshot = positions.get(positionKey(h.userId, h.fundCode));
    if (snapshot)
      snapshot.holding = h;
  }
  for (const lot of lots)
    positions.get(positionKey(lot.userId, lot.fundCode))?.lots.push(lot);
  return positions;
}

/**
 * 小轮撮合：只把已有确认日净值的订单放进处理页，缺净值的旧单不会堵住后续订单。
 * 游标按确认日/订单号循环，持续报错的首批也不能让后面的订单永远排不到。
 */
export async function settlePendingOrders(
  db: Db,
  _env: Env,
  now: Date = new Date(),
  options: SettleOptions = {},
): Promise<SettleResult> {
  const maxQueries = Math.min(options.maxQueries ?? SETTLE_MAX_QUERIES, SETTLE_MAX_QUERIES);
  if (!Number.isInteger(maxQueries) || maxQueries < 8)
    throw new Error("撮合查询预算必须为 8 至 40 的整数");
  const maxOrders = Math.min(options.maxOrders ?? 100, 100);
  if (!Number.isInteger(maxOrders) || maxOrders < 1)
    throw new Error("撮合条数必须为 1 至 100 的整数");
  const budget = new QueryBudget(maxQueries);
  const startedAt = Date.now();
  const today = toBeijing(now).format("YYYY-MM-DD");
  const due = and(eq(orders.status, "pending"), lte(orders.confirmDate, today));
  const navMatch = and(eq(orders.fundCode, fundNav.fundCode), eq(orders.confirmDate, fundNav.navDate));
  // 覆盖迁移后旧 Worker 在途写入的漏网冻结；只补可证明关联，计入本轮 D1 预算。
  budget.take();
  await backfillLegacyPlanFreezes(db);
  budget.take();
  const [counts] = await db.select({
    total: sql<number>`count(*)`,
    ready: sql<number>`count(${fundNav.navDate})`,
  }).from(orders).leftJoin(fundNav, navMatch).where(due);
  const result: SettleResult = {
    confirmed: 0,
    skipped: counts.total - counts.ready,
    failed: 0,
    errors: 0,
    deferred: counts.ready,
    remaining: counts.total,
    queries: budget.used,
  };
  if (counts.ready === 0)
    return result;

  budget.take();
  const state = await db.query.cronState.findFirst({ where: eq(cronState.job, "settle") });
  const [cursorDate = "", cursorId = "0"] = (state?.cursor ?? "").split(":");
  budget.take();
  const page = await db.select({ order: orders, nav: fundNav.unitNav, fund })
    .from(orders)
    .innerJoin(fundNav, navMatch)
    .leftJoin(fund, eq(fund.code, orders.fundCode))
    .where(due)
    .orderBy(
      // 先处理游标之后的订单，走到尾部后再回到最早的一页。
      sql`CASE WHEN ${orders.confirmDate} > ${cursorDate}
        OR (${orders.confirmDate} = ${cursorDate} AND ${orders.id} > ${Number(cursorId) || 0}) THEN 0 ELSE 1 END`,
      asc(orders.confirmDate),
      asc(orders.id),
    )
    .limit(maxOrders);
  const positions = await loadPositions(db, page.map(row => row.order), budget);
  let cursor = state?.cursor ?? "";
  const attemptedIds: number[] = [];
  for (const row of page) {
    // 非法参数在发起成交前抛出，所以每单只会成交或失败退款一次 batch，另留一次收尾。
    if (budget.used + 2 > budget.limit || Date.now() - startedAt >= (options.budgetMs ?? SETTLE_BUDGET_MS))
      break;
    const order = row.order;
    cursor = `${order.confirmDate}:${order.id}`;
    attemptedIds.push(order.id);
    const context: SettlementContext = {
      fund: row.fund,
      position: positions.get(positionKey(order.userId, order.fundCode)),
      budget,
    };
    try {
      const won = order.side === "buy"
        ? await settleBuyOrder(db, order, row.nav, now, context)
        : await settleSellOrder(db, order, row.nav, now, context);
      if (won)
        result.confirmed++;
      else
        result.skipped++;
    }
    catch (error) {
      if (error instanceof InvalidOrderError) {
        try {
          if (await failOrder(db, order, error.message, now, budget))
            result.failed++;
          else
            result.skipped++;
        }
        catch (refundError) {
          result.errors++;
          console.error(`[settle] 订单 ${order.id} 失败退款未提交，保持 pending：${String(refundError)}`);
        }
      }
      else {
        result.errors++;
        console.error(`[settle] 订单 ${order.id} 技术异常，保持 pending：${String(error)}`);
      }
    }
  }

  // 本轮即便只有技术错误也推进游标；错误订单到下一圈重试，不饿死其他用户。
  budget.take();
  const [, remaining] = await db.batch([
    db.insert(cronState).values({ job: "settle", cursor }).onConflictDoUpdate({ target: cronState.job, set: { cursor }, where: eq(cronState.cursor, state?.cursor ?? "") }),
    db.select({
      total: sql<number>`count(*)`,
      // 用真实身份排除本轮已尝试委托；其他轮成交/撤单后不能继续报成 deferred。
      // ID 集合只占一个 JSON 参数，满页 100 单时也不会碰 D1 的参数上限。
      deferred: sql<number>`coalesce(sum(CASE WHEN ${fundNav.navDate} IS NOT NULL
        AND ${orders.id} NOT IN (SELECT value FROM json_each(${JSON.stringify(attemptedIds)})) THEN 1 ELSE 0 END), 0)`,
    }).from(orders).leftJoin(fundNav, navMatch).where(due),
  ]);
  result.remaining = remaining[0].total;
  result.deferred = remaining[0].deferred;
  result.queries = budget.used;
  return result;
}

async function getContext(db: Db, order: OrderRow, supplied?: SettlementContext): Promise<SettlementContext> {
  if (supplied)
    return supplied;
  const budget = new QueryBudget(SETTLE_MAX_QUERIES);
  budget.take();
  const f = await db.query.fund.findFirst({ where: eq(fund.code, order.fundCode) });
  return { fund: f ?? null, budget };
}

/**
 * 每次尝试一个随机 token。CAS 与所有条件副作用在同一 D1 batch 中提交：
 * 竞争失败者的 token 从未入库，因此后续语句都影响 0 行；任意语句失败则全部回滚。
 * 不使用会把金融事务拆成多个提交的 runBatch 分块工具。
 */
function tokenGuard(d1: D1Database, query: string, params: unknown[], orderId: number, token: string) {
  return d1.prepare(query).bind(...params, orderId, token);
}

const WON = "EXISTS (SELECT 1 FROM orders WHERE id = ? AND settle_token = ?)";

/** 原生条件 batch 也复用现金相对量/余额快照原语，不能另起一套现金口径。 */
function guardedCashSql(d1: D1Database, query: SQL, orderId: number, token: string) {
  const compiled = new SQLiteSyncDialect().sqlToQuery(query);
  return tokenGuard(d1, compiled.sql, compiled.params, orderId, token);
}
// 同时核对原始冻结与净冻结，只有金额和账本一致的委托版本才能成交。
const FROZEN = `(SELECT -coalesce(sum(amount), 0) FROM transactions
  WHERE order_id = orders.id AND user_id = orders.user_id AND type IN ('buy', 'amend')) = orders.amount
  AND EXISTS (SELECT 1 FROM transactions WHERE order_id = orders.id
    AND user_id = orders.user_id AND type = 'buy' AND amount < 0)`;

/** 确认买单；同一持仓使用相对量 upsert，不会覆盖另一张并发买单。 */
export async function settleBuyOrder(db: Db, order: OrderRow, navScaled: number, now: Date, supplied?: SettlementContext): Promise<boolean> {
  if (order.amount === null || !Number.isSafeInteger(order.amount) || order.amount <= 0)
    throw new InvalidOrderError("买单缺少有效申购金额");
  const context = await getContext(db, order, supplied);
  const calc = calcPurchase({ amountCents: order.amount, navScaled, purchaseRate: context.fund?.purchaseRate ?? 0 });
  const token = crypto.randomUUID();
  const d1 = db.$client;
  context.budget.take();
  const results = await d1.batch<{ id: number }>([
    d1.prepare(`UPDATE orders SET status = 'confirmed', deal_nav = ?, deal_shares = ?, deal_amount = ?, fee = ?, settle_token = ?
      WHERE id = ? AND status = 'pending' AND amount = ? AND ${FROZEN}
      AND EXISTS (SELECT 1 FROM account WHERE user_id = orders.user_id)`)
      .bind(navScaled, calc.sharesScaled, calc.netAmountCents, calc.feeCents, token, order.id, order.amount),
    tokenGuard(d1, `INSERT INTO share_lot (user_id, fund_code, shares, cost, confirm_date, order_id)
      SELECT ?, ?, ?, ?, ?, ? WHERE ${WON} RETURNING id`, [order.userId, order.fundCode, calc.sharesScaled, order.amount, order.confirmDate, order.id], order.id, token),
    tokenGuard(d1, `INSERT INTO holding (user_id, fund_code, total_shares, total_cost, settle_version)
      SELECT ?, ?, ?, ?, 1 WHERE ${WON}
      ON CONFLICT(user_id, fund_code) DO UPDATE SET total_shares = holding.total_shares + excluded.total_shares,
        total_cost = holding.total_cost + excluded.total_cost, settle_version = holding.settle_version + 1`, [order.userId, order.fundCode, calc.sharesScaled, order.amount], order.id, token),
  ]);
  const won = results[0].meta.changes === 1;
  if (won && context.position) {
    const position = context.position;
    const h = position.holding;
    position.holding = {
      userId: order.userId,
      fundCode: order.fundCode,
      totalShares: (h?.totalShares ?? 0) + calc.sharesScaled,
      totalCost: (h?.totalCost ?? 0) + order.amount,
      settleVersion: (h?.settleVersion ?? 0) + 1,
    };
    position.lots.push({
      id: results[1].results[0].id,
      userId: order.userId,
      fundCode: order.fundCode,
      shares: calc.sharesScaled,
      cost: order.amount,
      confirmDate: order.confirmDate,
      orderId: order.id,
    });
  }
  void now;
  return won;
}

/** FIFO 赎回：版本守卫保证试算的批次快照仍有效，失败者下轮重读后重算。 */
export async function settleSellOrder(db: Db, order: OrderRow, navScaled: number, now: Date, supplied?: SettlementContext): Promise<boolean> {
  if (order.shares === null || !Number.isSafeInteger(order.shares) || order.shares <= 0)
    throw new InvalidOrderError("卖单缺少有效赎回份额");
  const context = await getContext(db, order, supplied);
  let position = context.position;
  if (!position) {
    context.budget.take();
    const h = await db.query.holding.findFirst({ where: and(eq(holding.userId, order.userId), eq(holding.fundCode, order.fundCode)) });
    context.budget.take();
    const lots = await db.select().from(shareLot).where(and(eq(shareLot.userId, order.userId), eq(shareLot.fundCode, order.fundCode))).orderBy(asc(shareLot.confirmDate), asc(shareLot.id));
    position = { holding: h ?? null, lots };
  }
  const h = position.holding;
  if (!h || position.lots.reduce((sum, lot) => sum + lot.shares, 0) !== h.totalShares
    || position.lots.reduce((sum, lot) => sum + lot.cost, 0) !== h.totalCost) {
    throw new Error("持仓与份额批次不一致，需核查后重试");
  }
  // 延迟撮合时持仓可能已含更晚确认的买入，旧卖单不能消耗“未来”批次。
  // 若当时可用批次不足，领域层会抛出技术不一致，订单保留 pending 待核查。
  const eligibleLots = position.lots.filter(lot => lot.confirmDate <= order.confirmDate);
  const calc = calcRedeem({
    lots: eligibleLots.map(lot => ({ id: lot.id, sharesScaled: lot.shares, costCents: lot.cost, confirmDate: lot.confirmDate })),
    redeemSharesScaled: order.shares,
    navScaled,
    confirmDate: order.confirmDate,
    tiers: context.fund?.redeemTiers ?? DEFAULT_REDEEM_TIERS,
  });
  const token = crypto.randomUUID();
  const d1 = db.$client;
  const consumed = JSON.stringify(calc.lotResults.map(lot => ({ id: lot.lotId, shares: lot.consumedSharesScaled, cost: lot.costCents })));
  const statements = [
    d1.prepare(`UPDATE orders SET status = 'confirmed', deal_nav = ?, deal_shares = ?, deal_amount = ?, fee = ?, settle_token = ?
      WHERE id = ? AND status = 'pending' AND shares = ?
      -- 游标轮转或缺净值不能改变同一持仓的卖出顺序；与状态 CAS 一起原子检查。
      AND NOT EXISTS (SELECT 1 FROM orders earlier WHERE earlier.user_id = orders.user_id
        AND earlier.fund_code = orders.fund_code AND earlier.side = 'sell' AND earlier.status = 'pending'
        AND (earlier.confirm_date < orders.confirm_date OR (earlier.confirm_date = orders.confirm_date AND earlier.id < orders.id)))
      AND EXISTS (SELECT 1 FROM holding WHERE user_id = ? AND fund_code = ? AND settle_version = ? AND total_shares = ? AND total_cost = ?)
      AND EXISTS (SELECT 1 FROM account WHERE user_id = ?)`)
      .bind(navScaled, order.shares, calc.totalNetCents, calc.totalFeeCents, token, order.id, order.shares, order.userId, order.fundCode, h.settleVersion, h.totalShares, h.totalCost, order.userId),
    // JSON 一个参数携带批次消耗表，无论跨多少批次都不拆金融事务，也不会撞 100 绑定参数。
    tokenGuard(d1, `UPDATE share_lot SET
      shares = shares - (SELECT json_extract(value, '$.shares') FROM json_each(?) WHERE json_extract(value, '$.id') = share_lot.id),
      cost = cost - (SELECT json_extract(value, '$.cost') FROM json_each(?) WHERE json_extract(value, '$.id') = share_lot.id)
      WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?)) AND ${WON}`, [consumed, consumed, consumed], order.id, token),
    tokenGuard(d1, `DELETE FROM share_lot WHERE user_id = ? AND fund_code = ? AND shares = 0 AND ${WON}`, [order.userId, order.fundCode], order.id, token),
    tokenGuard(d1, `UPDATE holding SET total_shares = total_shares - ?, total_cost = total_cost - ?, settle_version = settle_version + 1
      WHERE user_id = ? AND fund_code = ? AND ${WON}`, [order.shares, calc.totalCostCents, order.userId, order.fundCode], order.id, token),
    guardedCashSql(d1, sql`UPDATE account SET cash = ${cashDelta(calc.totalNetCents)}
      WHERE user_id = ${order.userId} AND ${sql.raw(WON)}`, order.id, token),
    guardedCashSql(d1, sql`INSERT INTO transactions (user_id, type, amount, balance, order_id, note, created_at)
      SELECT ${order.userId}, 'sell', ${calc.totalGrossCents}, ${cashNow(order.userId, calc.totalFeeCents)},
        ${order.id}, ${`赎回 ${context.fund?.name ?? order.fundCode} 到账`}, ${now.getTime()} WHERE ${sql.raw(WON)}`, order.id, token),
  ];
  if (calc.totalFeeCents > 0) {
    statements.push(guardedCashSql(d1, sql`INSERT INTO transactions (user_id, type, amount, balance, order_id, note, created_at)
      SELECT ${order.userId}, 'fee', ${-calc.totalFeeCents}, ${cashNow(order.userId)},
        ${order.id}, ${"赎回手续费"}, ${now.getTime()} WHERE ${sql.raw(WON)}`, order.id, token));
  }
  context.budget.take();
  const results = await d1.batch(statements);
  const won = results[0].meta.changes === 1;
  if (won) {
    h.totalShares -= order.shares;
    h.totalCost -= calc.totalCostCents;
    h.settleVersion++;
    const byId = new Map(calc.lotResults.map(lot => [lot.lotId, lot]));
    position.lots = position.lots.flatMap((lot) => {
      const used = byId.get(lot.id);
      if (!used)
        return [lot];
      return lot.shares === used.consumedSharesScaled ? [] : [{ ...lot, shares: lot.shares - used.consumedSharesScaled, cost: lot.cost - used.costCents }];
    });
  }
  return won;
}

/** 业务失败与冻结现金冲正同批提交；冻结缺失或改单竞争时整批让路。 */
export async function failOrder(db: Db, order: OrderRow, reason: string, now: Date, budget?: QueryBudget): Promise<boolean> {
  const token = crypto.randomUUID();
  const d1 = db.$client;
  const refund = order.side === "buy" && order.amount !== null && order.amount > 0;
  const statements = [
    d1.prepare(`UPDATE orders SET status = 'failed', fail_reason = ?, settle_token = ?
      WHERE id = ? AND status = 'pending' AND amount IS ? AND shares IS ?
      ${refund ? `AND ${FROZEN} AND EXISTS (SELECT 1 FROM account WHERE user_id = orders.user_id)` : ""}`)
      .bind(reason, token, order.id, order.amount, order.shares),
  ];
  if (refund) {
    statements.push(
      guardedCashSql(d1, sql`UPDATE account SET cash = ${cashDelta(order.amount!)}
        WHERE user_id = ${order.userId} AND ${sql.raw(WON)}`, order.id, token),
      guardedCashSql(d1, sql`INSERT INTO transactions (user_id, type, amount, balance, order_id, note, created_at)
        SELECT ${order.userId}, 'buy', ${order.amount}, ${cashNow(order.userId)}, ${order.id},
          ${`申购失败退款：${reason}`}, ${now.getTime()} WHERE ${sql.raw(WON)}`, order.id, token),
    );
  }
  budget?.take();
  const results = await d1.batch(statements);
  return results[0].meta.changes === 1;
}
