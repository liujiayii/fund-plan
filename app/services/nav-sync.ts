import type { NavRow } from "./fund-data";
import type { Db } from "~/db/client";
import { lastClosedTradingDay, toBeijing } from "~/domain/trading-calendar";
import { fetchNavHistory, NAV_FETCH_TIMEOUT_BACKGROUND_MS } from "./fund-data";

/** 默认仍保留旧调用的八分钟窗口；高频 Cron 可主动传入更短预算。 */
export const NAV_SYNC_BUDGET_MS = 8 * 60 * 1000;
const NAV_SYNC_MAX_QUERIES = 40;
const NAV_ROWS_PER_STATEMENT = 20;

export interface SyncNavResult {
  /** 实际新增或修订的净值行数；未变化行不会反复消耗 D1 写入额度。 */
  synced: number;
  funds: number;
  attempted: number;
  empty: number;
  /** 本轮结束仍有未尝试任务的基金数，包含只完成最近窗口的旧单基金。 */
  deferred: number;
  /** 实际 D1 调用次数，batch 整体计一次。 */
  queries: number;
}

export interface SyncNavOptions {
  /** D1 调用预算；一个 batch 整体计一次，默认给后续任务留下十次余量。 */
  maxQueries?: number;
  now?: Date;
}

interface Candidate {
  code: string;
  priority: number;
  missingDates: string | null;
}

interface NavWork {
  code: string;
  /** null 为最近三十行；日期任务专门补最近窗口之外的待确认订单。 */
  date: string | null;
}

interface NavCursor {
  scope: string;
  remaining: NavWork[];
}

function readCursor(value: string, scope: string): NavCursor | null {
  if (!value)
    return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null)
      return null;
    const data = parsed as Record<string, unknown>;
    if (data.scope !== scope || !Array.isArray(data.remaining))
      return null;
    const remaining: NavWork[] = [];
    for (const item of data.remaining) {
      if (typeof item !== "object" || item === null)
        return null;
      const work = item as Record<string, unknown>;
      if (typeof work.code !== "string" || (work.date !== null && typeof work.date !== "string"))
        return null;
      remaining.push({ code: work.code, date: work.date });
    }
    return { scope, remaining };
  }
  catch {
    console.warn("[settle] 净值续跑游标损坏，本轮重新建立清单");
    return null;
  }
}

function workKey(work: NavWork): string {
  return `${work.code}:${work.date ?? "latest"}`;
}

function encodeCursor(scope: string, remaining: NavWork[]): string {
  return remaining.length ? JSON.stringify({ scope, remaining }) : "";
}

/**
 * 同步净值，以有限 D1 调用和墙钟预算分轮推进。
 *
 * 清单优先级仍是待确认订单、缺最近收盘净值的持仓、其余持仓。第一次创建
 * 清单后把「本轮剩余任务」持久化，后续触发继续往后走；拉空也前进，整轮
 * 结束才重新按优先级建下一轮，避免每次八分钟都只碰到最前面的基金。
 */
export async function syncNav(
  db: Db,
  env: Env,
  fundCodes?: string[],
  budgetMs = NAV_SYNC_BUDGET_MS,
  options: SyncNavOptions = {},
): Promise<SyncNavResult> {
  const requestedQueries = Number.isFinite(options.maxQueries) ? options.maxQueries! : NAV_SYNC_MAX_QUERIES;
  const maxQueries = Math.min(NAV_SYNC_MAX_QUERIES, Math.max(0, Math.floor(requestedQueries)));
  const funds = new Set(fundCodes).size;
  const emptyResult: SyncNavResult = { synced: 0, funds, attempted: 0, empty: 0, deferred: funds, queries: 0 };
  // 至少要读候选与已有游标。预算不足时不发出任何可能越限的调用。
  if (maxQueries < 2)
    return emptyResult;

  const startedAt = Date.now();
  const now = options.now ?? new Date();
  const today = toBeijing(now).format("YYYY-MM-DD");
  const d1 = db.$client;
  let queries = 0;
  queries++;
  // 所有用户/基金一次聚合；不随清单长度逐项查询，也不受 IN 参数数量限制。
  const { results: tracked } = await d1.prepare(`
    SELECT code, min(priority) AS priority, max(missingDates) AS missingDates
    FROM (
      SELECT o.fund_code AS code, 0 AS priority,
        group_concat(DISTINCT CASE
          WHEN o.confirm_date <= ? AND n.nav_date IS NULL THEN o.confirm_date
        END) AS missingDates
      FROM orders o
      LEFT JOIN fund_nav n ON n.fund_code = o.fund_code AND n.nav_date = o.confirm_date
      WHERE o.status = 'pending'
      GROUP BY o.fund_code
      UNION ALL
      SELECT DISTINCT h.fund_code AS code,
        CASE WHEN EXISTS (
          SELECT 1 FROM fund_nav n WHERE n.fund_code = h.fund_code AND n.nav_date = ?
        ) THEN 2 ELSE 1 END AS priority,
        NULL AS missingDates
      FROM holding h
    )
    GROUP BY code
    ORDER BY priority, code
  `).bind(today, lastClosedTradingDay(now)).all<Candidate>();
  const byCode = new Map(tracked.map(item => [item.code, item]));
  const candidates = fundCodes
    ? [...new Set(fundCodes)].map(code => byCode.get(code) ?? { code, priority: 0, missingDates: null })
    : tracked;
  const result = { ...emptyResult, funds: candidates.length };
  const scope = fundCodes ? [...new Set(fundCodes)].join(",") : "*";
  queries++;
  const state = await d1.prepare("SELECT cursor FROM cron_state WHERE job = 'nav'").first<{ cursor: string }>();
  let persisted = state?.cursor ?? "";
  const previous = readCursor(persisted, scope);
  // 先让每只候选拿到最新净值；单只基金积压很多旧日期时不能挡住全站的新数据。
  const fresh: NavWork[] = candidates.map(candidate => ({ code: candidate.code, date: null }));
  const missingByFund = candidates.map(candidate => candidate.missingDates?.split(",").sort() ?? []);
  const maxMissing = missingByFund.reduce((max, dates) => Math.max(max, dates.length), 0);
  // 历史缺口按各基金最早日期轮转，既补最老订单，也不让单只基金占满所有小轮。
  for (let offset = 0; offset < maxMissing; offset++) {
    for (let i = 0; i < candidates.length; i++) {
      const date = missingByFund[i][offset];
      if (date)
        fresh.push({ code: candidates[i].code, date });
    }
  }
  const eligible = new Set(fresh.map(workKey));
  // 已取消/已确认的旧日期任务可以移除；新任务下轮再入队，不能不断插队饿死队尾。
  let remaining = previous ? previous.remaining.filter(work => eligible.has(workKey(work))) : fresh;
  let needsCheckpoint = previous !== null && encodeCursor(scope, remaining) !== persisted;
  const available = new Set<string>();
  const attempted = new Map<string, boolean>();

  /** 游标 CAS 防止两个重复派发的 Cron 用旧清单把已推进的位置覆盖回去。 */
  const cursorWrite = (cursor: string) => d1.prepare(`
    INSERT INTO cron_state (job, cursor) VALUES ('nav', ?)
    ON CONFLICT(job) DO UPDATE SET cursor = excluded.cursor WHERE cron_state.cursor = ?
  `).bind(cursor, persisted);

  while (remaining.length) {
    const work = remaining[0];
    if (work.date && available.has(workKey(work))) {
      remaining = remaining.slice(1);
      needsCheckpoint = true;
      continue;
    }
    if (queries >= maxQueries || Date.now() - startedAt >= budgetMs)
      break;

    attempted.set(work.code, attempted.get(work.code) ?? false);
    const rows = await fetchNavHistory(
      env,
      work.code,
      work.date ? 1 : 30,
      NAV_FETCH_TIMEOUT_BACKGROUND_MS,
      work.date ? { startDate: work.date, endDate: work.date } : undefined,
    );
    if (rows.length) {
      attempted.set(work.code, true);
      for (const row of rows)
        available.add(workKey({ code: work.code, date: row.navDate }));
    }
    else {
      console.warn(`[settle] 基金 ${work.code}${work.date ? `（${work.date}）` : ""} 净值拉取为空，跳过`);
    }

    const next = remaining.slice(1);
    const cursor = encodeCursor(scope, next);
    const writes: D1PreparedStatement[] = [];
    for (let i = 0; i < rows.length; i += NAV_ROWS_PER_STATEMENT) {
      const chunk = rows.slice(i, i + NAV_ROWS_PER_STATEMENT);
      writes.push(navUpsert(d1, work.code, chunk));
    }
    // 网络拉取耗尽时间后仍提交已到手的这一小批；游标与数据必须一起成功。
    writes.push(cursorWrite(cursor));
    queries++;
    const committed = await d1.batch(writes);
    result.synced += committed.slice(0, -1).reduce((sum, item) => sum + item.meta.changes, 0);
    if (!committed.at(-1)?.meta.changes) {
      console.warn("[settle] 净值续跑游标已由另一轮推进，本轮让路");
      return finish();
    }
    remaining = next;
    persisted = cursor;
    needsCheckpoint = false;
  }

  // 最近窗口已顺带补齐某些日期，最后移除这些任务时只需写一次游标。
  if (needsCheckpoint && queries < maxQueries) {
    queries++;
    await d1.batch([cursorWrite(encodeCursor(scope, remaining))]);
  }
  return finish();

  function finish(): SyncNavResult {
    result.attempted = attempted.size;
    result.empty = [...attempted.values()].filter(hasRows => !hasRows).length;
    result.deferred = new Set(remaining.map(work => work.code)).size;
    result.queries = queries;
    if (result.attempted > 0 && result.empty === result.attempted) {
      console.error(`[settle] 本轮尝试的 ${result.attempted} 只基金净值全部拉空——订单继续等待净值（基金：${[...attempted.keys()].join("、")}）`);
    }
    return result;
  }
}

/** 每行五列、每语句二十行，恰好不超过 D1 的一百个绑定参数。 */
function navUpsert(d1: D1Database, code: string, rows: NavRow[]): D1PreparedStatement {
  const values = rows.flatMap(row => [code, row.navDate, row.unitNav, row.accNav, row.growthRate]);
  return d1.prepare(`
    INSERT INTO fund_nav (fund_code, nav_date, unit_nav, acc_nav, growth_rate)
    VALUES ${rows.map(() => "(?, ?, ?, ?, ?)").join(", ")}
    ON CONFLICT(fund_code, nav_date) DO UPDATE SET
      unit_nav = excluded.unit_nav,
      acc_nav = excluded.acc_nav,
      growth_rate = excluded.growth_rate
    WHERE fund_nav.unit_nav IS NOT excluded.unit_nav
      OR fund_nav.acc_nav IS NOT excluded.acc_nav
      OR fund_nav.growth_rate IS NOT excluded.growth_rate
  `).bind(...values);
}
