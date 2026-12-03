import { getDb } from "~/db/client";
import { scanDcaPlans } from "~/services/dca-service";
import { syncNav } from "~/services/nav-sync";
import { purgeExpiredSessions } from "~/services/session";
import { settlePendingOrders } from "~/services/settle";

/** 本项目使用三条触发器；表达式是 UTC，北京时间覆盖 08:00 至 23:55。 */
const CRON_DCA_SCAN = "0 2 * * *";
const CRON_NAV = "*/10 0-15 * * *";
const CRON_SETTLE = "5-59/10 0-15 * * *";
const MAX_QUERIES = 40;
// 单轮最多四分钟，给相隔五分钟的任务留出余量；积压由后续轮次继续消化。
const ROUND_BUDGET_MS = 4 * 60 * 1000;

interface ScheduledTasks {
  scanDcaPlans: typeof scanDcaPlans;
  syncNav: typeof syncNav;
  settlePendingOrders: typeof settlePendingOrders;
  purgeExpiredSessions: typeof purgeExpiredSessions;
}

const DEFAULT_TASKS: ScheduledTasks = {
  scanDcaPlans,
  syncNav,
  settlePendingOrders,
  purgeExpiredSessions,
};

/**
 * 每次 invocation 只跑一类钱路任务，各自独享 D1 查询预算。
 * 任务边界可注入以测试真实分派；生产入口使用默认实现，不加载完整 SSR 路由来测 Cron。
 * 技术异常记录明确原因后继续抛出，让 Cloudflare 的 invocation 状态如实反映失败。
 */
export async function runScheduled(
  controller: Pick<ScheduledController, "cron" | "scheduledTime">,
  env: Env,
  tasks: ScheduledTasks = DEFAULT_TASKS,
): Promise<void> {
  const db = getDb(env.DB);
  const now = new Date(controller.scheduledTime);
  const startedAt = Date.now();
  const { cron } = controller;

  try {
    if (cron === CRON_DCA_SCAN) {
      const result = await tasks.scanDcaPlans(db, env, now);
      console.log(JSON.stringify({ event: "cron.dca", cron, ...result }));
      return;
    }

    if (cron === CRON_NAV) {
      const result = await tasks.syncNav(db, env, undefined, ROUND_BUDGET_MS, { maxQueries: MAX_QUERIES, now });
      console.log(JSON.stringify({ event: "cron.nav", cron, ...result }));
      // 空清单是正常闲置；真正试过却全部拉空，必须让平台能识别本轮失败。
      if (result.attempted > 0 && result.empty === result.attempted)
        throw new Error("本轮尝试的基金净值全部拉空，订单继续等待后续轮次重试");
      return;
    }

    if (cron === CRON_SETTLE) {
      const result = await tasks.settlePendingOrders(db, env, now, {
        maxQueries: MAX_QUERIES,
        budgetMs: ROUND_BUDGET_MS,
      });
      let queries = result.queries;
      let sessionsPurged = false;
      try {
        // 服务允许继续处理同轮其他订单，但技术故障不能被最终汇总伪装成成功。
        if (result.errors > 0)
          throw new Error(`撮合出现 ${result.errors} 笔技术异常，未完成订单留待下轮重试`);

        // 清会话也占一次真实 D1 调用；达到任一预算时，把余量留给下轮钱路。
        if (queries < MAX_QUERIES && Date.now() - startedAt < ROUND_BUDGET_MS) {
          queries++;
          await tasks.purgeExpiredSessions(db);
          sessionsPurged = true;
        }
      }
      finally {
        // 即使清理失败，也保留已完成撮合与整次 invocation 实际调用次数。
        console.log(JSON.stringify({ event: "cron.settle", cron, ...result, queries, sessionsPurged }));
      }
      return;
    }

    console.warn(JSON.stringify({ event: "cron.unknown", cron }));
  }
  catch (err) {
    console.error(JSON.stringify({ event: "cron.error", cron, error: String(err) }));
    throw err;
  }
}
