import type { SQL } from "drizzle-orm";
import type { Db } from "~/db/client";
import { desc, eq, sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { checkin } from "~/db/schema";
import { calcCheckinReward, calcStreak } from "~/domain/checkin";
import { toBeijing } from "~/domain/trading-calendar";
import { cashDelta, cashNow } from "./cash";

/** 同一天只发一次奖励，返回本次入账结果，未入账时返回 null。 */
export async function doCheckin(db: Db, userId: number, now = new Date()) {
  const today = toBeijing(now).format("YYYY-MM-DD");
  const last = await db.query.checkin.findFirst({
    where: eq(checkin.userId, userId),
    orderBy: desc(checkin.checkinDate),
  });
  if (last && last.checkinDate >= today)
    return null;

  const streak = calcStreak(last?.checkinDate ?? null, last?.streak ?? 0, today);
  const reward = calcCheckinReward(streak);
  const d1 = db.$client;
  const dialect = new SQLiteSyncDialect();
  const prepare = (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    return d1.prepare(compiled.sql).bind(...compiled.params);
  };

  // 唯一键让并发请求只有一个能插入签到记录，后两条语句用 changes() 继承结果。
  // 余额按相对量更新，并与签到记录、流水一起提交，避免覆盖并发申购等资金变动。
  const [claim] = await d1.batch([
    prepare(sql`INSERT INTO checkin (user_id, checkin_date, reward, streak)
      SELECT ${userId}, ${today}, ${reward}, ${streak}
      FROM account JOIN user ON user.id = account.user_id
      WHERE account.user_id = ${userId} AND user.role = 'user'
      ON CONFLICT (user_id, checkin_date) DO NOTHING`),
    prepare(sql`UPDATE account SET cash = ${cashDelta(reward)}, total_checkin = total_checkin + ${reward}
      WHERE user_id = ${userId} AND changes() = 1`),
    prepare(sql`INSERT INTO transactions (user_id, type, amount, balance, note, created_at)
      SELECT ${userId}, 'checkin', ${reward}, ${cashNow(userId)},
        ${`连续登录第 ${streak} 天奖励`}, ${now.getTime()} WHERE changes() = 1`),
  ]);
  return claim.meta.changes === 1 ? { reward, streak } : null;
}
