import { Hono } from "hono";
import type { SQL } from "bun";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { auth } from "../auth";
import {
  BOT_NAME_MAX,
  botSlug,
  computeBotDeveloperId,
  getBotSlugOwner,
  getOwnedBotDeveloperIds,
  claimBotSlugAndInsert,
  listBotKeys,
} from "../services/botKeys";
import { getViewerDevIds } from "../services/visibility";
import { inList } from "../db/utils";
import { mapSessionFor } from "./sessions";

const createSchema = z.object({
  name: z.string().trim().min(1).max(BOT_NAME_MAX),
});

const shareSchema = z.object({ share_details: z.boolean() });

function clampInt(val: string | undefined, def: number, max: number): number {
  if (!val) return def;
  const n = Number(val);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : def;
}

/**
 * /api/bot-keys: mint, list and revoke bot API keys (migration 059). Session
 * auth only (not plugin-accessible), so a key can never mint another key.
 */
export function botKeysRoutes(sql: SQL) {
  const app = new Hono();

  app.get("/", async (c) => {
    const user = c.get("user" as never) as { id: string };
    const orgId = c.get("orgId" as never) as string;
    const rows = await listBotKeys(sql, user.id, orgId);
    return c.json(
      (rows as any[]).map((r) => ({
        keyId: r.key_id,
        botName: r.bot_name,
        developerId: r.developer_id,
        start: r.start,
        expiresAt: r.expires_at,
        enabled: r.enabled !== false,
        createdAt: r.created_at,
      })),
    );
  });

  app.post("/", zValidator("json", createSchema), async (c) => {
    const user = c.get("user" as never) as { id: string };
    const orgId = c.get("orgId" as never) as string;
    const { name } = c.req.valid("json");
    const slug = botSlug(name);
    if (!slug) {
      return c.json({ error: "A bot name needs at least one letter or digit" }, 400);
    }
    const owner = await getBotSlugOwner(sql, orgId, slug);
    if (owner && owner !== user.id) {
      return c.json({ error: "Another member of this organization already has a bot with this name" }, 409);
    }

    const created = (await auth.api.createApiKey({
      body: { userId: user.id, name: `Bot: ${name}` } as any,
    })) as { id?: string; key?: string } | null;
    if (!created?.id || !created.key) {
      return c.json({ error: "Failed to create API key" }, 500);
    }

    const bot = {
      keyId: created.id,
      orgId,
      ownerUserId: user.id,
      name,
      slug,
      developerId: computeBotDeveloperId(orgId, slug),
    };
    // Never leave a minted key behind without its bot row: it would ingest as its owner.
    const revokeMinted = () => sql`DELETE FROM apikey WHERE id = ${created.id}`.catch(() => {});
    try {
      if ((await claimBotSlugAndInsert(sql, bot)) === "taken") {
        await revokeMinted();
        return c.json({ error: "Another member of this organization already has a bot with this name" }, 409);
      }
    } catch (err) {
      await revokeMinted();
      console.error("[bot-keys] insert failed:", (err as Error).message);
      return c.json({ error: "Failed to create bot key" }, 500);
    }

    // The key is returned once, like better-auth's own create.
    return c.json({ keyId: bot.keyId, key: created.key, botName: name, developerId: bot.developerId }, 201);
  });

  // Revoke: deletes the better-auth key. The bot_api_keys row stays so the
  // bot's history keeps its owner; the key no longer verifies.
  app.delete("/:keyId", async (c) => {
    const user = c.get("user" as never) as { id: string };
    const orgId = c.get("orgId" as never) as string;
    const keyId = c.req.param("keyId");
    const [row] = await sql`
      SELECT key_id FROM bot_api_keys
      WHERE key_id = ${keyId} AND owner_user_id = ${user.id} AND organization_id = ${orgId}`;
    if (!row) return c.json({ error: "Bot key not found" }, 404);
    await sql`DELETE FROM apikey WHERE id = ${keyId} AND "referenceId" = ${user.id}`;
    return c.json({ ok: true });
  });

  return app;
}

/**
 * /api/bots: the bots dashboard. Bots of the active org with their activity.
 * Bots are automation, not people, so per-bot numbers are fine here; tokens,
 * cost and project names still follow session visibility (the owner, or a bot
 * whose sessions are shared with the team).
 */
export function botsRoutes(sql: SQL) {
  const app = new Hono();

  app.get("/", async (c) => {
    const user = c.get("user" as never) as { id: string };
    const orgId = c.get("orgId" as never) as string;
    const botIds = (c.get("orgBotDeveloperIds" as never) as string[] | undefined) ?? [];
    const days = clampInt(c.req.query("days"), 30, 365);
    if (botIds.length === 0) {
      return c.json({ days, bots: [], daily: [], totals: emptyTotals() });
    }
    const owned = new Set(await getOwnedBotDeveloperIds(sql, user.id, orgId));

    const rows = (await sql`
      SELECT d.id, d.name, d.first_seen, d.last_seen, d.share_details,
        (SELECT COUNT(*)::INT FROM sessions s WHERE s.developer_id = d.id AND s.status = 'active') AS active_sessions,
        (SELECT COUNT(*)::INT FROM sessions s
          WHERE s.developer_id = d.id AND s.started_at >= NOW() - make_interval(days => ${days})) AS sessions,
        (SELECT COUNT(*)::INT FROM events e JOIN sessions s ON s.id = e.session_id
          WHERE s.developer_id = d.id AND e.event_type IN ('tool.complete', 'tool.fail')
            AND e.created_at >= NOW() - make_interval(days => ${days})) AS tool_calls,
        (SELECT COUNT(*)::INT FROM events e JOIN sessions s ON s.id = e.session_id
          WHERE s.developer_id = d.id AND e.event_type = 'tool.fail'
            AND e.created_at >= NOW() - make_interval(days => ${days})) AS tool_failures,
        (SELECT COUNT(*)::INT FROM events e JOIN sessions s ON s.id = e.session_id
          WHERE s.developer_id = d.id AND e.event_type = 'prompt.submit'
            AND e.created_at >= NOW() - make_interval(days => ${days})) AS prompts,
        (SELECT COALESCE(SUM(s.total_input_tokens + s.total_output_tokens
                             + s.total_cache_creation_tokens + s.total_cache_read_tokens), 0)::BIGINT
          FROM sessions s
          WHERE s.developer_id = d.id AND s.started_at >= NOW() - make_interval(days => ${days})) AS tokens,
        (SELECT COALESCE(SUM(s.estimated_cost_usd), 0)::FLOAT FROM sessions s
          WHERE s.developer_id = d.id AND s.started_at >= NOW() - make_interval(days => ${days})) AS cost_usd,
        -- What teammates of a sharing bot may see: private sessions are activity-only for them.
        (SELECT COALESCE(SUM(s.total_input_tokens + s.total_output_tokens
                             + s.total_cache_creation_tokens + s.total_cache_read_tokens), 0)::BIGINT
          FROM sessions s
          WHERE s.developer_id = d.id AND s.started_at >= NOW() - make_interval(days => ${days})
            AND COALESCE(s.privacy_mode, '') <> 'private') AS shared_tokens,
        (SELECT COALESCE(SUM(s.estimated_cost_usd), 0)::FLOAT FROM sessions s
          WHERE s.developer_id = d.id AND s.started_at >= NOW() - make_interval(days => ${days})
            AND COALESCE(s.privacy_mode, '') <> 'private') AS shared_cost_usd,
        (SELECT b.owner_user_id FROM bot_api_keys b WHERE b.developer_id = d.id ORDER BY b.created_at LIMIT 1) AS owner_user_id,
        (SELECT COUNT(*)::INT FROM bot_api_keys b JOIN apikey k ON k.id = b.key_id
          WHERE b.developer_id = d.id) AS live_keys
      FROM developers d
      WHERE d.id IN (${inList(botIds)})
      ORDER BY d.last_seen DESC`) as any[];

    const ownerIds = [...new Set(rows.map((r) => r.owner_user_id).filter(Boolean))] as string[];
    const owners = new Map<string, string>();
    if (ownerIds.length > 0) {
      const users = (await sql`SELECT id, name FROM auth_user WHERE id IN (${inList(ownerIds)})`) as any[];
      for (const u of users) owners.set(u.id, u.name);
    }

    const bots = rows.map((r) => {
      const mine = owned.has(r.id);
      // Usage is the owner's business unless the bot shares its sessions, and
      // then teammates only get its non-private sessions.
      const shared = r.share_details === true;
      return {
        id: r.id,
        name: r.name,
        kind: "bot" as const,
        ownerName: owners.get(r.owner_user_id) ?? null,
        mine,
        shareDetails: r.share_details === true,
        firstSeen: r.first_seen,
        lastSeen: r.last_seen,
        activeSessions: Number(r.active_sessions ?? 0),
        sessions: Number(r.sessions ?? 0),
        prompts: Number(r.prompts ?? 0),
        toolCalls: Number(r.tool_calls ?? 0),
        toolFailures: Number(r.tool_failures ?? 0),
        liveKeys: Number(r.live_keys ?? 0),
        tokens: mine ? Number(r.tokens ?? 0) : shared ? Number(r.shared_tokens ?? 0) : null,
        costUsd: mine ? Number(r.cost_usd ?? 0) : shared ? Number(r.shared_cost_usd ?? 0) : null,
      };
    });

    // Daily activity of all bots together (sessions and tool calls).
    const daily = (await sql`
      SELECT date_trunc('day', e.created_at)::DATE AS day,
        COUNT(DISTINCT e.session_id)::INT AS sessions,
        COUNT(*) FILTER (WHERE e.event_type IN ('tool.complete', 'tool.fail'))::INT AS tool_calls,
        COUNT(*) FILTER (WHERE e.event_type = 'tool.fail')::INT AS tool_failures
      FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE s.developer_id IN (${inList(botIds)})
        AND e.created_at >= NOW() - make_interval(days => ${days})
      GROUP BY 1 ORDER BY 1`) as any[];

    const totals = bots.reduce(
      (t, b) => ({
        bots: t.bots + 1,
        activeSessions: t.activeSessions + b.activeSessions,
        sessions: t.sessions + b.sessions,
        toolCalls: t.toolCalls + b.toolCalls,
        toolFailures: t.toolFailures + b.toolFailures,
      }),
      emptyTotals(),
    );

    return c.json({
      days,
      bots,
      totals,
      daily: daily.map((d) => ({
        day: typeof d.day === "string" ? d.day : new Date(d.day).toISOString().slice(0, 10),
        sessions: Number(d.sessions),
        toolCalls: Number(d.tool_calls),
        toolFailures: Number(d.tool_failures),
      })),
    });
  });

  // Recent sessions of the org's bots, redacted per viewer like /api/sessions.
  app.get("/sessions", async (c) => {
    const botIds = (c.get("orgBotDeveloperIds" as never) as string[] | undefined) ?? [];
    const limit = clampInt(c.req.query("limit"), 50, 200);
    const only = c.req.query("developerId");
    const ids = only ? botIds.filter((id) => id === only) : botIds;
    if (ids.length === 0) return c.json([]);
    const rows = (await sql`
      SELECT s.*, d.name AS developer_name, d.email AS developer_email, d.kind AS developer_kind,
        d.share_details AS owner_share_details,
        (SELECT COUNT(*)::INT FROM events WHERE session_id = s.id) AS event_count
      FROM sessions s JOIN developers d ON d.id = s.developer_id
      WHERE s.developer_id IN (${inList(ids)})
      ORDER BY s.started_at DESC
      LIMIT ${limit}`) as any[];
    const viewerDevIds = await getViewerDevIds(sql, c);
    return c.json(rows.map((row) => mapSessionFor(row, viewerDevIds, { list: true })));
  });

  // "Share this bot's sessions with my team": owner only.
  app.put("/:developerId/sharing", zValidator("json", shareSchema), async (c) => {
    const user = c.get("user" as never) as { id: string };
    const orgId = c.get("orgId" as never) as string;
    const developerId = c.req.param("developerId");
    const owned = await getOwnedBotDeveloperIds(sql, user.id, orgId);
    if (!owned.includes(developerId)) return c.json({ error: "Bot not found" }, 404);
    const { share_details } = c.req.valid("json");
    await sql`
      UPDATE developers
      SET share_details = ${share_details},
          team_sharing_consented_at = CASE WHEN ${share_details} THEN NOW() ELSE team_sharing_consented_at END
      WHERE id = ${developerId} AND kind = 'bot'`;
    return c.json({ ok: true, share_details });
  });

  return app;
}

function emptyTotals() {
  return { bots: 0, activeSessions: 0, sessions: 0, toolCalls: 0, toolFailures: 0 };
}
