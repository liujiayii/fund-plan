import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "~/db/client";
import { account, session, transactions, user } from "~/db/schema";
import { action as settingsAction } from "~/routes/me.settings";
import { loader as publicLoader } from "~/routes/users.$id";
import { registerUser } from "~/services/auth";
import { createSession, sessionCookie } from "~/services/session";
import { CloudflareContext } from "../../workers/app";

async function resetTables() {
  const db = getDb(env.DB);
  await db.delete(transactions);
  await db.delete(session);
  await db.delete(account);
  await db.delete(user);
}

beforeEach(resetTables);

function fakeContext(): unknown {
  return {
    get: (key: unknown) =>
      key === CloudflareContext
        ? { env, ctx: { waitUntil: () => {} } }
        : undefined,
  };
}

function authed(token: string, url: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  headers.set("Cookie", sessionCookie(token));
  return new Request(url, { ...init, headers });
}

describe("/users/:id loader", () => {
  it("游客可查看曾关闭公开的用户组合", async () => {
    const db = getDb(env.DB);
    const bob = await registerUser(db, env, "bob", "hunter2");
    await db.update(user).set({ portfolioPublic: 0 }).where(eq(user.id, bob.id));

    const data = await publicLoader({
      request: new Request(`https://x.dev/users/${bob.id}`),
      params: { id: String(bob.id) },
      context: fakeContext(),
    } as never);
    expect(data.detail.user.username).toBe("bob");
  });

  it("登录后也可查看自己的公开组合", async () => {
    const db = getDb(env.DB);
    const alice = await registerUser(db, env, "alice", "hunter2");
    const token = await createSession(db, alice.id);

    const data = await publicLoader({
      request: authed(token, `https://x.dev/users/${alice.id}`),
      params: { id: String(alice.id) },
      context: fakeContext(),
    } as never);
    expect(data.detail.user.username).toBe("alice");
  });

  it.each(["99999", "abc"])("游客访问不存在或无效的用户 ID %s 返回 404", async (id) => {
    await expect(publicLoader({
      request: new Request(`https://x.dev/users/${id}`),
      params: { id },
      context: fakeContext(),
    } as never)).rejects.toMatchObject({ status: 404 });
  });
});

describe("设置页", () => {
  it("拒绝旧的关闭组合公开请求", async () => {
    const db = getDb(env.DB);
    const alice = await registerUser(db, env, "alice", "hunter2");
    const token = await createSession(db, alice.id);

    const result = await settingsAction({
      request: authed(token, "https://x.dev/me/settings", {
        method: "POST",
        body: new URLSearchParams({ intent: "setPortfolioPublic", portfolioPublic: "0" }),
      }),
      context: fakeContext(),
    } as never);
    expect(result).toEqual({ error: "未知操作" });
  });
});
