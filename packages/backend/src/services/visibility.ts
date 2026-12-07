import type { SQL } from "bun";
import type { WsMessage } from "@devscope/shared";
import { getSessionAudience, getSessionVisibilityRows, getSharingDeveloperIds } from "../db";
import { broadcastToOrgByViewer } from "../ws/handler";
import { getAllDeveloperIdsForUser } from "./developerLink";
import { getOwnedBotDeveloperIds, getRequestBot } from "./botKeys";

/**
 * What a viewer may see of one session and its events.
 *
 * - self:     the viewer owns the session — everything.
 * - shared:   the owner opted in (developers.share_details) and the session is
 *             not plugin-private — everything the owner sees.
 * - activity: anything else — identity, status and timing only.
 */
export type Visibility = "self" | "shared" | "activity";

export function teammateVisibility(
  ownerShareDetails: boolean | null | undefined,
  privacyMode: string | null | undefined,
): Exclude<Visibility, "self"> {
  return ownerShareDetails === true && privacyMode !== "private" ? "shared" : "activity";
}

export function resolveVisibility(opts: {
  viewerDevIds: string[];
  ownerDevId: string;
  ownerShareDetails: boolean | null | undefined;
  privacyMode: string | null | undefined;
}): Visibility {
  if (opts.viewerDevIds.includes(opts.ownerDevId)) return "self";
  return teammateVisibility(opts.ownerShareDetails, opts.privacyMode);
}

/** Resolve visibility for a session row that carries owner_share_details. */
export function visibilityForRow(row: any, viewerDevIds: string[]): Visibility {
  return resolveVisibility({
    viewerDevIds,
    ownerDevId: row.developer_id,
    ownerShareDetails: row.owner_share_details,
    privacyMode: row.privacy_mode,
  });
}

// Allowlists: anything not listed is dropped for activity-only viewers, so a
// column added later stays hidden until someone decides it is safe to show.
const ACTIVITY_SESSION_KEYS = [
  "id", "developer_id", "developer_name", "developer_email", "developer_kind",
  "started_at", "ended_at", "last_event_at", "status", "event_count", "context_clear_count",
] as const;

const ACTIVITY_EVENT_KEYS = [
  "id", "session_id", "event_type", "created_at",
  "timestamp", "sessionId", "developerId", "developerName", "developerEmail", "developerKind", "eventType",
  "developer_kind",
] as const;

function pick(obj: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (k in obj) out[k] = obj[k];
  return out;
}

// Per-session tokens and cost: only on a session's own page, never in lists
// or exports of other people's sessions (no per-developer comparisons).
const USAGE_SESSION_KEYS = [
  "total_input_tokens", "total_output_tokens", "total_cache_creation_tokens",
  "total_cache_read_tokens", "estimated_cost_usd", "peak_context_tokens", "token_source",
  "segment_peak_input", "segment_peak_output", "segment_peak_cache_creation", "segment_peak_cache_read",
] as const;

/** Redact a session row for a list or export: also drops usage unless it is the viewer's own. */
export function redactSessionListRow(row: Record<string, unknown>, v: Visibility): Record<string, unknown> {
  const redacted = redactSessionRow(row, v);
  if (v === "self") return redacted;
  const out = { ...redacted };
  for (const k of USAGE_SESSION_KEYS) delete out[k];
  return out;
}

/** Redact a snake_case session row from the DB. */
export function redactSessionRow(row: Record<string, unknown>, v: Visibility): Record<string, unknown> {
  if (v !== "activity") return row;
  return { ...pick(row, ACTIVITY_SESSION_KEYS), project_path: null, project_name: null };
}

/**
 * Redact an event, either a DB row (snake_case) or a DevscopeEvent (camelCase).
 * shared: drops transcriptPath, a local filesystem path only the owner can use.
 * activity: project fields nulled when present, payload emptied.
 */
export function redactEvent(event: Record<string, unknown>, v: Visibility): Record<string, unknown> {
  if (v === "self") return event;
  if (v === "shared") {
    const payload = event.payload as Record<string, unknown> | null | undefined;
    if (!payload || typeof payload !== "object" || !("transcriptPath" in payload)) return event;
    const { transcriptPath: _local, ...rest } = payload;
    return { ...event, payload: rest };
  }
  const out: Record<string, unknown> = pick(event, ACTIVITY_EVENT_KEYS);
  for (const k of ["project_name", "project_path", "projectName", "projectPath"]) {
    if (k in event) out[k] = null;
  }
  out.payload = {};
  return out;
}

/**
 * Who the caller *is*: the developer ids linked to the authenticated user, or
 * for a bot key (migration 059) the bot alone. "My" views, hook endpoints and
 * personal settings use this, so a person's own numbers never include their
 * bots and a bot never acts as its owner.
 */
export async function getSelfDevIds(sql: SQL, c: { get: (k: never) => unknown }): Promise<string[]> {
  const bot = getRequestBot(c);
  if (bot) return [bot.developerId];
  const user = c.get("user" as never) as { id?: string } | undefined;
  return user?.id ? await getAllDeveloperIdsForUser(sql, user.id) : [];
}

/**
 * Whose sessions the caller sees in full (visibility "self"): their own ids
 * plus the bots they own, so an owner can read what their automation did.
 * Visibility only: never use this to scope metrics (see getSelfDevIds).
 */
export async function getViewerDevIds(sql: SQL, c: { get: (k: never) => unknown }): Promise<string[]> {
  const self = await getSelfDevIds(sql, c);
  if (getRequestBot(c)) return self;
  const user = c.get("user" as never) as { id?: string } | undefined;
  if (!user?.id) return self;
  const orgId = c.get("orgId" as never) as string | undefined;
  const bots = await getOwnedBotDeveloperIds(sql, user.id, orgId);
  return bots.length === 0 ? self : [...new Set([...self, ...bots])];
}

/** The active org's developer ids, as `orgScopeMiddleware` set them. */
export function getOrgDevIds(c: { get: (k: never) => unknown }): string[] {
  return (c.get("orgDeveloperIds" as never) as string[] | undefined) ?? [];
}

/** Every developer id in the active org, bots included, for single-session lookups. */
export function getAllOrgDevIds(c: { get: (k: never) => unknown }): string[] {
  return (
    (c.get("orgAllDeveloperIds" as never) as string[] | undefined) ??
    (c.get("orgDeveloperIds" as never) as string[] | undefined) ??
    []
  );
}

/**
 * The caller's own developer ids within the active org. Plugin hook endpoints
 * look only at these, never at teammates'.
 */
export async function getOwnOrgDevIds(sql: SQL, c: { get: (k: never) => unknown }): Promise<string[]> {
  const own = await getSelfDevIds(sql, c);
  const org = new Set(getAllOrgDevIds(c));
  return own.filter((d) => org.has(d));
}

/** `getSearchableDevIds` for the caller of this request. */
export async function getSearchableDevIdsFor(sql: SQL, c: { get: (k: never) => unknown }): Promise<string[]> {
  return getSearchableDevIds(sql, getOrgDevIds(c), await getViewerDevIds(sql, c));
}

/**
 * The org developers whose content this viewer may search: their own ids plus
 * everyone who opted in. Private sessions are excluded by the search queries.
 */
export async function getSearchableDevIds(
  sql: SQL,
  orgDevIds: string[],
  viewerDevIds: string[],
): Promise<string[]> {
  if (orgDevIds.length === 0) return [];
  const sharing = await getSharingDeveloperIds(sql, orgDevIds);
  const org = new Set(orgDevIds);
  return [...new Set([...viewerDevIds.filter((d) => org.has(d)), ...sharing])];
}

function reportSessionId(report: { report_type?: string; data_context?: unknown }): string | null {
  if (report.report_type !== "session") return null;
  const ctx = typeof report.data_context === "string" ? JSON.parse(report.data_context) : report.data_context;
  return (ctx as { session_id?: string } | null)?.session_id ?? null;
}

/**
 * Drop session-feedback reports about sessions this viewer only sees as
 * activity. Team reports (daily/weekly/custom) pass through.
 */
export async function filterVisibleReports<T extends { report_type?: string; data_context?: unknown }>(
  sql: SQL,
  reports: T[],
  viewerDevIds: string[],
): Promise<T[]> {
  const ids = [...new Set(reports.map(reportSessionId).filter((id): id is string => id !== null))];
  const sessions = new Map((await getSessionVisibilityRows(sql, ids)).map((r: any) => [r.id, r]));
  return reports.filter((r) => {
    const id = reportSessionId(r);
    if (id === null) return r.report_type !== "session";
    const row = sessions.get(id);
    return row !== undefined && visibilityForRow(row, viewerDevIds) !== "activity";
  });
}

/**
 * Broadcast a live update about one session: the owner's own connections get
 * `ownerMessage`; teammates get `teammateMessage(visibility)` (null = nothing).
 * If the audience lookup fails, teammates are treated as activity-only and no
 * connection is treated as the owner, so a failure never widens what is sent.
 */
export async function broadcastSessionUpdate(
  sql: SQL,
  orgIds: string[],
  session: { developerId: string; sessionId: string },
  ownerMessage: WsMessage,
  teammateMessage: (v: Exclude<Visibility, "self">) => WsMessage | null,
): Promise<void> {
  if (orgIds.length === 0) return;
  let audience = { shareDetails: false, privacyMode: null as string | null, ownerUserIds: [] as string[] };
  try {
    audience = await getSessionAudience(sql, session.developerId, session.sessionId);
  } catch (err) {
    console.error("[visibility] session audience lookup failed:", (err as Error).message);
  }
  const forTeammates = teammateMessage(teammateVisibility(audience.shareDetails, audience.privacyMode));
  for (const orgId of orgIds) {
    broadcastToOrgByViewer(orgId, audience.ownerUserIds, ownerMessage, forTeammates);
  }
}
