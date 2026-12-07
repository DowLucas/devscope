import type { SQL } from "bun";
import type { Context, Next } from "hono";
import { auth } from "../auth";
import { getOrgDeveloperIds } from "../services/developerLink";
import { getOrgBotDeveloperIds, getRequestBot, wantsBots } from "../services/botKeys";

export interface OrgScopeOptions {
  /**
   * Bot developers (developers.kind = 'bot', see migration 059):
   * - "exclude" (default): `orgDeveloperIds` holds people only, so team and
   *   per-person metrics never count automation. A request opts in with
   *   `?include_bots=1`, and a request made with a bot key always includes them
   *   (the bot must see its own data).
   * - "include": lists where bots appear next to people with a badge (live
   *   feed, sessions, developers, topology).
   */
  bots?: "include" | "exclude";
}

/**
 * Middleware that extracts the active organization from the session
 * and resolves the org's developer IDs onto the context.
 *
 * Sets `orgDeveloperIds` (scoped per `opts.bots`), `orgAllDeveloperIds`
 * (every developer in the org, for single-session lookups that must find a
 * bot's session either way), `orgBotDeveloperIds` and `includeBots`.
 */
export function orgScopeMiddleware(sql: SQL, opts: OrgScopeOptions = {}) {
  return async (c: Context, next: Next) => {
    const session = c.get("session" as never) as any;
    const user = c.get("user" as never) as any;
    const orgId = session?.activeOrganizationId;

    if (!orgId) {
      return c.json({ error: "No active organization" }, 403);
    }

    // activeOrganizationId is only a session hint (and may be cookie-cached);
    // membership in the member table is the source of truth.
    if (!user?.id) {
      return c.json({ error: "No active organization" }, 403);
    }
    const [membership] = await sql`
      SELECT 1 FROM member
      WHERE "organizationId" = ${orgId} AND "userId" = ${user.id}
      LIMIT 1`;
    if (!membership) {
      return c.json({ error: "Not a member of this organization" }, 403);
    }

    const devIds = await getOrgDeveloperIds(sql, orgId);
    const botIds = await getOrgBotDeveloperIds(sql, orgId);
    const includeBots =
      opts.bots === "include" ||
      getRequestBot(c) !== undefined ||
      wantsBots(c.req.query?.("include_bots"));
    const bots = new Set(botIds);
    c.set("orgId" as never, orgId as never);
    c.set("orgAllDeveloperIds" as never, devIds as never);
    c.set("orgBotDeveloperIds" as never, botIds.filter((id) => devIds.includes(id)) as never);
    c.set("includeBots" as never, includeBots as never);
    c.set(
      "orgDeveloperIds" as never,
      (includeBots ? devIds : devIds.filter((id) => !bots.has(id))) as never,
    );

    return next();
  };
}

/**
 * Middleware that requires the caller to be an admin or owner of the active org.
 */
export function requireOrgAdmin(sql: SQL) {
  return async (c: Context, next: Next) => {
    const session = c.get("session" as never) as any;
    const user = c.get("user" as never) as any;
    const orgId = session?.activeOrganizationId;

    if (!orgId || !user?.id) {
      return c.json({ error: "No active organization" }, 403);
    }

    const [membership] = await sql`
      SELECT role FROM member
      WHERE "organizationId" = ${orgId} AND "userId" = ${user.id}
      LIMIT 1`;

    const role = (membership as any)?.role;
    if (role !== "admin" && role !== "owner") {
      return c.json({ error: "Admin access required" }, 403);
    }

    return next();
  };
}

/**
 * Middleware that requires the caller to be a member of the active org.
 */
export function requireOrgMember(sql: SQL) {
  return async (c: Context, next: Next) => {
    const session = c.get("session" as never) as any;
    const user = c.get("user" as never) as any;
    const orgId = session?.activeOrganizationId;

    if (!orgId || !user?.id) {
      return c.json({ error: "No active organization" }, 403);
    }

    const [membership] = await sql`
      SELECT role FROM member
      WHERE "organizationId" = ${orgId} AND "userId" = ${user.id}
      LIMIT 1`;

    if (!membership) {
      return c.json({ error: "Not a member of this organization" }, 403);
    }

    c.set("orgRole" as never, (membership as any).role as never);
    return next();
  };
}
