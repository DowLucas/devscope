import type { SQL } from "bun";

/**
 * Bot API keys (migration 059).
 *
 * A bot key is a normal better-auth API key whose id is recorded in
 * `bot_api_keys`. Only the server writes that table (POST /api/bot-keys), so
 * whether a request comes from a bot is decided by the key itself, never by
 * anything the plugin sends.
 *
 * Events sent with a bot key land on the bot's own developer row
 * (`bot:<orgId>:<slug>`, kind 'bot'): linked to the key's org through
 * organization_developer, and never to the owner through user_developer_link.
 */
export interface BotKeyContext {
  keyId: string;
  orgId: string;
  ownerUserId: string;
  name: string;
  slug: string;
  developerId: string;
}

export const BOT_NAME_MAX = 60;

/** "Oppy (nightly)" -> "oppy-nightly". Empty when the name has no letters or digits. */
export function botSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, BOT_NAME_MAX);
}

/** Stable per bot and org; never derived from anyone's email. */
export function computeBotDeveloperId(orgId: string, slug: string): string {
  return `bot:${orgId}:${slug}`;
}

export function isBotDeveloperId(id: string): boolean {
  return id.startsWith("bot:");
}

/** The bot behind this request, as requireApiKeyOrSession set it; undefined for people. */
export function getRequestBot(c: { get: (k: never) => unknown }): BotKeyContext | undefined {
  return (c.get("apiKeyBot" as never) as BotKeyContext | undefined) ?? undefined;
}

function rowToContext(row: any): BotKeyContext {
  return {
    keyId: row.key_id,
    orgId: row.organization_id,
    ownerUserId: row.owner_user_id,
    name: row.bot_name,
    slug: row.bot_slug,
    developerId: row.developer_id,
  };
}

/** The bot a verified key belongs to, or null for a personal key. */
export async function getBotKey(sql: SQL, keyId: string): Promise<BotKeyContext | null> {
  const [row] = await sql`
    SELECT key_id, organization_id, owner_user_id, bot_name, bot_slug, developer_id
    FROM bot_api_keys WHERE key_id = ${keyId}`;
  return row ? rowToContext(row) : null;
}

/**
 * Bot developer ids this user owns (any key, revoked ones included), optionally
 * within one org. Used for visibility only: an owner sees their bots' sessions
 * in full, but bots never count in the owner's "my" views or metrics.
 */
export async function getOwnedBotDeveloperIds(sql: SQL, userId: string, orgId?: string): Promise<string[]> {
  try {
    const rows = orgId
      ? await sql`
          SELECT DISTINCT developer_id FROM bot_api_keys
          WHERE owner_user_id = ${userId} AND organization_id = ${orgId}`
      : await sql`
          SELECT DISTINCT developer_id FROM bot_api_keys WHERE owner_user_id = ${userId}`;
    return (rows as any[]).map((r) => r?.developer_id).filter((id): id is string => typeof id === "string");
  } catch (err) {
    // Fails closed: the owner then sees their bots' sessions like a teammate would.
    console.error("[bot-keys] owned bot lookup failed:", (err as Error).message);
    return [];
  }
}

/** Dashboard users who own a bot developer (for live updates to the owner). */
export async function getBotOwnerUserIds(sql: SQL, developerId: string): Promise<string[]> {
  if (!isBotDeveloperId(developerId)) return [];
  const rows = await sql`
    SELECT DISTINCT owner_user_id FROM bot_api_keys WHERE developer_id = ${developerId}`;
  return (rows as any[]).map((r) => r.owner_user_id);
}

/**
 * Who owns a bot slug in an org: null when the slug is free. A bot name belongs
 * to the first user who created it, so a teammate cannot attach a key to
 * someone else's bot.
 */
export async function getBotSlugOwner(sql: SQL, orgId: string, slug: string): Promise<string | null> {
  const [row] = await sql`
    SELECT owner_user_id FROM bot_api_keys
    WHERE organization_id = ${orgId} AND bot_slug = ${slug}
    ORDER BY created_at ASC LIMIT 1`;
  return (row as any)?.owner_user_id ?? null;
}

/**
 * Record a bot key, claiming its slug for the owner atomically: a transaction
 * advisory lock per (org, slug) serialises concurrent creates, so two members
 * can never both own one bot. Returns "taken" when another member holds the
 * name (the caller then revokes the key it minted). The same owner may add
 * keys to their bot at any time (rotation); revoked rows stay.
 */
export async function claimBotSlugAndInsert(sql: SQL, bot: BotKeyContext): Promise<"ok" | "taken"> {
  return await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`bot-slug:${bot.orgId}:${bot.slug}`}, 0))`;
    const [owner] = await tx`
      SELECT owner_user_id FROM bot_api_keys
      WHERE organization_id = ${bot.orgId} AND bot_slug = ${bot.slug}
      ORDER BY created_at ASC LIMIT 1`;
    if (owner && (owner as any).owner_user_id !== bot.ownerUserId) return "taken" as const;
    await tx`
      INSERT INTO bot_api_keys (key_id, organization_id, owner_user_id, bot_name, bot_slug, developer_id)
      VALUES (${bot.keyId}, ${bot.orgId}, ${bot.ownerUserId}, ${bot.name}, ${bot.slug}, ${bot.developerId})`;
    return "ok" as const;
  });
}

/** Bot keys of one user in one org, joined to the better-auth key for display. */
export async function listBotKeys(sql: SQL, userId: string, orgId: string) {
  return await sql`
    SELECT b.key_id, b.bot_name, b.bot_slug, b.developer_id, b.created_at,
           k.start, k.name AS key_name, k."expiresAt" AS expires_at, k.enabled
    FROM bot_api_keys b
    JOIN apikey k ON k.id = b.key_id
    WHERE b.owner_user_id = ${userId} AND b.organization_id = ${orgId}
    ORDER BY b.created_at DESC`;
}

/**
 * Create or refresh the bot's developer row and link it to the bot's org.
 * Never touches user_developer_link: the bot is not the owner.
 */
export async function upsertBotDeveloper(sql: SQL, bot: BotKeyContext): Promise<void> {
  await sql`
    INSERT INTO developers (id, name, email, kind, first_seen, last_seen)
    VALUES (${bot.developerId}, ${bot.name}, '', 'bot', NOW(), NOW())
    ON CONFLICT(id) DO UPDATE SET
      name = ${bot.name},
      kind = 'bot',
      last_seen = NOW()`;
  await sql`
    INSERT INTO organization_developer (organization_id, developer_id)
    VALUES (${bot.orgId}, ${bot.developerId})
    ON CONFLICT DO NOTHING`;
}

/** Whether the bot's owner still belongs to the bot's org. A bot key stops working when they leave. */
export async function botOwnerIsMember(sql: SQL, bot: BotKeyContext): Promise<boolean> {
  const [row] = await sql`
    SELECT 1 FROM member
    WHERE "organizationId" = ${bot.orgId} AND "userId" = ${bot.ownerUserId}
    LIMIT 1`;
  return Boolean(row);
}

/** Bot developer ids linked to an org. */
export async function getOrgBotDeveloperIds(sql: SQL, orgId: string): Promise<string[]> {
  const rows = await sql`
    SELECT od.developer_id
    FROM organization_developer od
    JOIN developers d ON d.id = od.developer_id
    WHERE od.organization_id = ${orgId} AND d.kind = 'bot'`;
  return (rows as any[]).map((r) => r?.developer_id).filter((id): id is string => typeof id === "string");
}

/** An org's developer ids, split by kind. */
export async function getOrgDeveloperIdsByKind(
  sql: SQL,
  orgId: string,
): Promise<{ all: string[]; humans: string[]; bots: string[] }> {
  const rows = await sql`
    SELECT od.developer_id, COALESCE(d.kind, 'human') AS kind
    FROM organization_developer od
    LEFT JOIN developers d ON d.id = od.developer_id
    WHERE od.organization_id = ${orgId}`;
  const all: string[] = [];
  const humans: string[] = [];
  const bots: string[] = [];
  for (const r of rows as any[]) {
    all.push(r.developer_id);
    (r.kind === "bot" ? bots : humans).push(r.developer_id);
  }
  return { all, humans, bots };
}

/** Org developers that are people: what team metrics, digests and coaching use. */
export async function getOrgHumanDeveloperIds(sql: SQL, orgId: string): Promise<string[]> {
  return (await getOrgDeveloperIdsByKind(sql, orgId)).humans;
}

/** `include_bots=1|true` on the query string. */
export function wantsBots(value: string | undefined | null): boolean {
  return value === "1" || value === "true";
}
