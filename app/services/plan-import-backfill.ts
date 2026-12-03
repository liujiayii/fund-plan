import type { Db } from "~/db/client";
import migrationSql from "../../drizzle/0011_backfill_plan_buy_order_ids.sql?raw";

const PREDEPLOY_POLICY = "policy AS (SELECT 0 AS allow_amended)";
const RUNTIME_POLICY = "policy AS (SELECT 1 AS allow_amended)";

/**
 * 同一份严格匹配 SQL：预部署迁移只认未改单，新版周期任务再开放安全原额锚点。
 * 每轮补扫让切版时仍在执行的旧请求也能在完成后被下一轮发现，无需停写或猜排空时长。
 */
export async function backfillLegacyPlanFreezes(db: Db): Promise<number> {
  if (migrationSql.split(PREDEPLOY_POLICY).length !== 2)
    throw new Error("旧计划冻结回填 SQL 的预部署策略标记缺失或重复");
  const result = await db.$client.prepare(migrationSql.replace(PREDEPLOY_POLICY, RUNTIME_POLICY)).run();
  return result.meta.changes;
}
