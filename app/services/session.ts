import type { Db } from "~/db/client";
import { eq, lt, sql } from "drizzle-orm";
import { checkin, session, user } from "~/db/schema";
import { toBeijing } from "~/domain/trading-calendar";
import { doCheckin } from "./checkin-service";

/**
 * 会话管理。token 存在 httpOnly cookie 里，服务端用 session 表校验。
 * 不用 JWT——D1 查一次很便宜，而且服务端可随时吊销会话。
 */

/** Cookie 名 */
const COOKIE_NAME = "session";
/** 会话有效期：30 天 */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_TTL_SEC = SESSION_TTL_MS / 1000;
/** 活跃时间节流：5 分钟内同一用户只落盘一次，避免每个 loader 都打 UPDATE */
const LAST_ACTIVE_THROTTLE_MS = 5 * 60 * 1000;

/** 创建会话，返回 token */
export async function createSession(db: Db, userId: number): Promise<string> {
  const token = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, "");
  await db.insert(session).values({
    token,
    userId,
    expiresAt: Date.now() + SESSION_TTL_MS,
  });
  return token;
}

/** 显式登录和注册后自动登录都在跳转前尝试发放奖励。 */
export async function createLoginSession(db: Db, identity: { id: number; role: "admin" | "user" }): Promise<string> {
  const token = await createSession(db, identity.id);
  if (identity.role === "user")
    await tryDailyCheckin(db, identity.id, new Date());
  return token;
}

/** 签到写入失败时保留有效会话，下次访问会重新尝试。 */
async function tryDailyCheckin(db: Db, userId: number, now: Date): Promise<void> {
  try {
    await doCheckin(db, userId, now);
  }
  catch (err) {
    console.error(`[checkin] 用户 ${userId} 自动签到失败: ${String(err)}`);
  }
}

/**
 * 读取会话对应的用户。
 * 过期或不存在都返回 null；顺手把过期记录删掉，避免表无限增长。
 */
export async function readSession(
  db: Db,
  token: string,
): Promise<{ userId: number; username: string; role: "admin" | "user" } | null> {
  if (!token)
    return null;

  const now = new Date();
  const today = toBeijing(now).format("YYYY-MM-DD");
  const rows = await db
    .select({
      userId: session.userId,
      expiresAt: session.expiresAt,
      username: user.username,
      role: user.role,
      lastActiveAt: user.lastActiveAt,
      needsCheckin: sql<number>`CASE WHEN ${user.role} = 'user' THEN NOT EXISTS (
        SELECT 1 FROM ${checkin}
        WHERE ${checkin.userId} = ${user.id} AND ${checkin.checkinDate} = ${today}
      ) ELSE 0 END`,
    })
    .from(session)
    .innerJoin(user, eq(session.userId, user.id))
    .where(eq(session.token, token))
    .limit(1);

  const row = rows[0];
  if (!row)
    return null;

  const nowMs = now.getTime();
  // 过期：清理并视为未登录——过期会话不算活跃，别刷 last_active_at
  if (row.expiresAt <= nowMs) {
    await db.delete(session).where(eq(session.token, token));
    return null;
  }

  // 从没记过、或距上次落盘已超过节流窗口，才写一次。
  // 窗口内多一次 SELECT 零成本（原查询加一列），UPDATE 最多 5 分钟一次。
  if (row.lastActiveAt === null || nowMs - row.lastActiveAt > LAST_ACTIVE_THROTTLE_MS) {
    await db
      .update(user)
      .set({ lastActiveAt: nowMs })
      .where(eq(user.id, row.userId));
  }

  // 保留会话的用户跨日首次访问也算签到，独立于活跃时间的五分钟节流。
  if (row.needsCheckin)
    await tryDailyCheckin(db, row.userId, now);

  return { userId: row.userId, username: row.username, role: row.role };
}

/** 销毁指定会话（登出） */
export async function destroySession(db: Db, token: string): Promise<void> {
  if (!token)
    return;
  await db.delete(session).where(eq(session.token, token));
}

/** 清理所有过期会话（可由 Cron 顺带调用） */
export async function purgeExpiredSessions(db: Db): Promise<void> {
  await db.delete(session).where(lt(session.expiresAt, Date.now()));
}

/** 从请求头里解出会话 token */
export function readTokenFromRequest(request: Request): string {
  const cookie = request.headers.get("Cookie") ?? "";
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COOKIE_NAME)
      return rest.join("=");
  }
  return "";
}

/**
 * 序列化会话 Cookie。
 * HttpOnly 防 XSS 读取；SameSite=Lax 防 CSRF；Secure 让它只走 HTTPS。
 * 本地 http://localhost 开发时 Secure 会被浏览器豁免，不影响调试。
 */
export function sessionCookie(token: string, maxAgeSec = SESSION_TTL_SEC): string {
  return [
    `${COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Secure",
    `Max-Age=${maxAgeSec}`,
  ].join("; ");
}

/** 清除会话 Cookie（登出用） */
export function clearSessionCookie(): string {
  return [
    `${COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Secure",
    "Max-Age=0",
  ].join("; ");
}
