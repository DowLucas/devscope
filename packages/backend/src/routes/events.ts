import { Hono } from "hono";
import type { SQL } from "bun";
import type { DevscopeEvent, WsMessage } from "@devscope/shared";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import {
  upsertDeveloper,
  createSession,
  endSession,
  insertEvent,
  getRecentEvents,
  checkAlertThresholds,
  insertFrictionAlert,
  getFrictionRules,
  upsertClaudeMdSnapshot,
  updateSessionTokens,
  finalizeTokenSegment,
  applyUsageSnapshot,
} from "../db";
import { commandBackgroundCompletePayloadSchema, usageSnapshotSchema } from "../utils/eventSchemas";
import { recordCommandRun, settleBackgroundCommands } from "../db/commandQueries";
import { broadcastToOrg } from "../ws/handler";
import { autoLinkDeveloperToOrg, autoLinkUserToDeveloper, computeDeveloperId } from "../services/developerLink";
import { getRequestBot, upsertBotDeveloper } from "../services/botKeys";
import { broadcastSessionUpdate, getViewerDevIds, redactEvent, visibilityForRow } from "../services/visibility";
import { logEthicsEvent } from "../utils/ethicsAudit";
import { evaluateFriction, cleanupFrictionSession } from "../services/frictionDetector";
import { CURRENT_SALT_VERSION, deriveOrgSalt } from "../utils/orgSalt";
import {
  recordToolResult,
  shouldDedupNudge,
  clearStuckState,
  recentToolSummary,
  setPendingNudge,
} from "../services/sessionStuckState";
import { phraseNudge } from "../ai/workflows/nudgeWorkflow";
import { assessStuckness } from "../ai/detection/stuckness";

const eventSchema = z.object({
  id: z.string().min(1).max(200),
  timestamp: z.string().min(1).max(50),
  sessionId: z.string().min(1).max(200),
  developerId: z.string().min(1).max(200),
  developerName: z.string().min(1).max(200),
  developerEmail: z.string().max(500).optional().default(""),
  projectPath: z.string().max(1000),
  projectName: z.string().max(200),
  eventType: z.enum([
    "session.start", "session.end", "prompt.submit", "tool.start",
    "tool.complete", "tool.fail", "agent.start", "agent.stop",
    "response.complete", "notification", "compact.pending",
    "task.completed", "permission.request", "worktree.create",
    "worktree.remove", "config.change", "compact.complete",
    "elicitation.request", "elicitation.response",
    "instructions.loaded", "teammate.idle",
    // Added in plugin 0.15.0, for hook events Claude Code introduced after the
    // plugin was last updated. `worktree.create` / `worktree.remove` above are
    // retained deliberately: plugin versions before 0.15.0 stay installed in the
    // wild and keep sending them, and dropping the enum members would turn their
    // events into 400s. The 0.15.0 plugin no longer produces them.
    "tool.batch", "prompt.expansion", "response.failed", "model.switch",
    "permission.denied", "task.created", "cwd.change", "directory.added",
    "plugin.setup",
    // Added in plugin 0.35.0.
    "model.first_use",
    // Added in plugin 0.38.0.
    "command.background_complete",
  ]),
  payload: z.record(z.unknown()),
});

/**
 * Sanitize a timestamp string before inserting into PostgreSQL.
 * Fixes malformed timestamps like "2026-03-04T07:50:30.3NZ" produced by
 * plugins using `date +%3N` on macOS where %N (nanoseconds) is unsupported
 * and outputs the literal character "N".
 */
function sanitizeTimestamp(timestamp: string): string {
  const d = new Date(timestamp);
  if (!isNaN(d.getTime())) return d.toISOString();

  // Fix fractional seconds containing non-digit chars (e.g. ".3NZ" → ".3Z")
  const fixed = timestamp.replace(/\.(\d+)[A-Za-z]*Z$/, ".$1Z");
  const d2 = new Date(fixed);
  if (!isNaN(d2.getTime())) return d2.toISOString();

  // Last resort: use current time
  return new Date().toISOString();
}

function clampInt(val: string | undefined, def: number, max: number): number {
  if (!val) return def;
  const n = Number(val);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : def;
}

export function eventsRoutes(sql: SQL) {
  const app = new Hono();

  // --- Shared post-insert handler ---
  // Called by both POST / and POST /hook after insertEvent to run common
  // side-effects: compaction tracking, instruction snapshots, broadcasts.
  async function runPostInsertHandlers(
    event: DevscopeEvent,
    opts: {
      sessionCreatedOrReactivated: boolean;
      sessionEnded: boolean;
    }
  ): Promise<{
    devOrgs: any[];
    nudge: { type: "soft"; severity: string; message: string; signals: Record<string, unknown> } | null;
  }> {
    let nudgeOut: { type: "soft"; severity: string; message: string; signals: Record<string, unknown> } | null = null;
    // Look up developer's orgs for scoped broadcasting
    const devOrgs = await sql`SELECT organization_id FROM organization_developer WHERE developer_id = ${event.developerId}`;

    function broadcastToDevOrgs(msg: any) {
      for (const row of devOrgs as any[]) {
        broadcastToOrg(row.organization_id, msg);
      }
    }

    // Updates that describe what the session is doing: the owner always gets
    // them, teammates only when the session is shared with them.
    const orgIds = (devOrgs as any[]).map((r) => r.organization_id);
    const sessionRef = { developerId: event.developerId, sessionId: event.sessionId };
    function broadcastSessionDetail(msg: WsMessage) {
      return broadcastSessionUpdate(sql, orgIds, sessionRef, msg, (v) => (v === "shared" ? msg : null));
    }

    // Session status broadcasts
    if (opts.sessionCreatedOrReactivated) {
      broadcastToDevOrgs({ type: "session.update", data: { sessionId: event.sessionId, status: "active" } });
      broadcastToDevOrgs({ type: "developer.update", data: { developerId: event.developerId } });
    } else if (opts.sessionEnded) {
      broadcastToDevOrgs({ type: "session.update", data: { sessionId: event.sessionId, status: "ended" } });
      broadcastToDevOrgs({ type: "developer.update", data: { developerId: event.developerId } });
    }

    // Owners get the full event; teammates what services/visibility.ts allows.
    await broadcastSessionUpdate(
      sql,
      orgIds,
      sessionRef,
      { type: "event.new", data: event },
      (v) => ({ type: "event.new", data: redactEvent(event as unknown as Record<string, unknown>, v) }),
    );

    // Increment compaction count on compact.complete, track peak context usage, and finalize token segment
    if (event.eventType === "compact.complete") {
      try {
        const tokensBefore = Number((event.payload as any).tokensBefore ?? 0);
        await sql`UPDATE sessions SET
          compaction_count = compaction_count + 1,
          peak_context_tokens = GREATEST(peak_context_tokens, ${tokensBefore})
        WHERE id = ${event.sessionId}`;
      } catch {
        // Don't block event ingestion
      }
      try {
        await finalizeTokenSegment(sql, event.sessionId);
      } catch (e) {
        console.error("[tokens] finalizeTokenSegment failed:", (e as Error).message);
      }
    }

    // Update session token usage on response.complete or session.end.
    // Plugin 0.23.0+ sends usageSnapshot: exact per-model totals summed from
    // the transcript, which replace everything else. Older plugins only send
    // tokenUsage (the last API call's usage), kept on the legacy path until
    // the token estimator replaces it (see migration 055).
    if (event.eventType === "response.complete" || event.eventType === "session.end") {
      const payload = event.payload as Record<string, unknown>;
      const snapshot = usageSnapshotSchema.safeParse(payload.usageSnapshot);
      const tokenUsage = payload.tokenUsage as { inputTokens?: unknown } | undefined;
      try {
        if (snapshot.success) {
          await applyUsageSnapshot(sql, event.sessionId, snapshot.data);
        } else if (tokenUsage && typeof tokenUsage.inputTokens === "number") {
          await updateSessionTokens(sql, event.sessionId, tokenUsage as Parameters<typeof updateSessionTokens>[2]);
        }
      } catch (e) {
        console.error("[tokens] usage update failed:", (e as Error).message);
      }
    }

    // Capture instruction files on instructions.loaded (privacy-aware)
    if (event.eventType === "instructions.loaded") {
      const files = (event.payload as any).files;
      if (Array.isArray(files)) {
        // Look up the session's privacy mode to respect redaction
        let sessionPrivacyMode: string | null = null;
        try {
          const [sessionRow] = await sql`SELECT privacy_mode FROM sessions WHERE id = ${event.sessionId}`;
          sessionPrivacyMode = (sessionRow as any)?.privacy_mode ?? null;
        } catch {
          // Default to null (standard mode) if lookup fails
        }

        for (const row of devOrgs as any[]) {
          for (const file of files.slice(0, 10)) {
            try {
              await upsertClaudeMdSnapshot(sql, {
                organization_id: row.organization_id,
                project_name: event.projectName,
                project_path: event.projectPath,
                content_hash: file.hash,
                content_size: file.size,
                content_text: sessionPrivacyMode === "private" ? null : (file.content ?? null),
                file_type: file.type ?? "claude_md",
                session_id: event.sessionId,
                developer_id: event.developerId,
              });
            } catch {
              // Ignore snapshot errors
            }
          }
        }
      }
    }

    // Check alert thresholds on tool failures (skip interrupts — they're not errors)
    if (event.eventType === "tool.fail") {
      const toolPayload = event.payload as { toolName?: string; isInterrupt?: boolean };
      if (!toolPayload.isInterrupt) {
        const toolName = toolPayload.toolName ?? "unknown";
        const alert = await checkAlertThresholds(sql, event.sessionId, toolName);
        if (alert) {
          await broadcastSessionDetail({ type: "alert.triggered", data: alert });
        }
      }
    }

    // Bash command timing (command_runs, migration 058). Never blocks ingestion.
    if (event.eventType === "tool.complete" || event.eventType === "tool.fail") {
      await recordCommandRun(sql, event).catch((e) =>
        console.error("[commands] recordCommandRun failed:", (e as Error).message),
      );
    }
    if (event.eventType === "command.background_complete") {
      const parsed = commandBackgroundCompletePayloadSchema.safeParse(event.payload);
      if (parsed.success) {
        await settleBackgroundCommands(sql, event.developerId, parsed.data.commands).catch((e) =>
          console.error("[commands] settleBackgroundCommands failed:", (e as Error).message),
        );
      }
    }

    // Track per-session stuck state for the proactive nudge layer
    if (event.eventType === "tool.fail" || event.eventType === "tool.complete") {
      const tp = event.payload as any;
      const inputHash = typeof tp?.toolInputHash === "string" ? tp.toolInputHash : null;
      const toolName = typeof tp?.toolName === "string" ? tp.toolName : null;
      if (inputHash && toolName) {
        recordToolResult(
          event.sessionId,
          toolName,
          inputHash,
          event.eventType === "tool.complete",
        );
      }
    }

    // Friction detection for active sessions
    let firstTrippedAlert: { rule_type: string; data_context: any; severity: string; description: string } | null = null;
    if (["tool.fail", "prompt.submit", "tool.complete", "response.complete"].includes(event.eventType)) {
      try {
        for (const row of devOrgs as any[]) {
          const orgId = row.organization_id;
          const rules = await getFrictionRules(sql, orgId);
          const frictionAlert = evaluateFriction(event.sessionId, event, rules);
          if (frictionAlert) {
            const saved = await insertFrictionAlert(sql, { ...frictionAlert, organization_id: orgId });
            await broadcastSessionDetail({ type: "friction.alert", data: saved });
            if (!firstTrippedAlert) {
              firstTrippedAlert = {
                rule_type: frictionAlert.rule_type,
                data_context: frictionAlert.data_context,
                severity: frictionAlert.severity,
                description: frictionAlert.description,
              };
            }
          }
        }
      } catch {
        // Don't block event ingestion on friction errors
      }
    }

    // Build a soft nudge from the first tripped alert (if any).
    // Dedupe per (session, rule_type) so we don't nudge every event during
    // an ongoing loop. Failures here must not block ingestion.
    if (firstTrippedAlert && (event.eventType === "tool.fail" || event.eventType === "tool.complete")) {
      const ruleKey = `${firstTrippedAlert.rule_type}`;
      if (!shouldDedupNudge(event.sessionId, ruleKey)) {
        try {
          const ctx = firstTrippedAlert.data_context ?? {};
          const toolName = typeof ctx.toolName === "string" ? ctx.toolName : "(multiple)";
          const failureCount =
            typeof ctx.failureCount === "number"
              ? ctx.failureCount
              : typeof ctx.uniqueToolCount === "number"
                ? ctx.uniqueToolCount
                : 0;

          // The counter-based rule has tripped; ask whether the session is
          // actually stuck before interrupting. Fails open — a null verdict
          // means the gate could not run, and the nudge goes out as before.
          const verdict = await assessStuckness({
            ruleType: firstTrippedAlert.rule_type,
            toolName,
            failureCount,
            recentTools: recentToolSummary(event.sessionId),
          });
          if (!verdict || verdict.shouldNudge) {
            const message = await phraseNudge({
              ruleType: firstTrippedAlert.rule_type,
              toolName,
              failureCount,
              staticSuggestion: firstTrippedAlert.description,
            });
            nudgeOut = {
              type: "soft",
              severity: firstTrippedAlert.severity,
              message,
              signals: { rule_type: firstTrippedAlert.rule_type, ...ctx },
            };
            setPendingNudge(event.sessionId, {
              rule: firstTrippedAlert.rule_type,
              severity: firstTrippedAlert.severity,
              message,
            });
          }
        } catch (err) {
          console.error("[nudge] phrasing failed:", (err as Error).message);
        }
      }
    }

    // Clean up friction state on session end
    if (event.eventType === "session.end") {
      cleanupFrictionSession(event.sessionId);
      clearStuckState(event.sessionId);
    }

    return { devOrgs, nudge: nudgeOut };
  }

  app.post("/", zValidator("json", eventSchema), async (c) => {
    const event = c.req.valid("json") as unknown as DevscopeEvent;
    event.timestamp = sanitizeTimestamp(event.timestamp);

    // Identity-trust gate (DEV-90). The plugin declares a developerId in the
    // body computed locally as SHA256(git config user.email). The route can
    // not trust that on its own — without verification, any holder of a valid
    // API key could post events under any developerId of their choosing, and
    // the same human running with a divergent git/SaaS email lands in two
    // distinct developer rows (one per ingestion path).
    //
    // Rule (overwrite-on-insert):
    //   1. Require API-key auth + an auth-user email; otherwise 401.
    //   2. Compute the canonical developerId server-side from the API-key
    //      owner's auth-account email and OVERWRITE the body's identity
    //      fields before persisting. The plugin-declared developerId,
    //      developerName, and developerEmail are treated as advisory hints
    //      and are not stored.
    //
    // This converges with /api/events/hook, which already derives identity
    // server-side, so a single human producing events on either path lands
    // on one developer row even when their git email and SaaS account email
    // differ.
    const apiKeyUserId = c.get("apiKeyUserId" as never) as string | undefined;
    const authUser = c.get("user" as never) as { id?: string; name?: string; email?: string } | undefined;
    if (!apiKeyUserId || !authUser?.email) {
      return c.json({ error: "Event ingestion requires authenticated API key" }, 401);
    }
    // Bot keys (migration 059): the key alone decides. The event lands on the
    // bot's own developer row, linked to the key's org and never to the owner,
    // whatever identity or "bot" flag the body claims.
    const bot = getRequestBot(c);
    if (bot) {
      event.developerId = bot.developerId;
      event.developerEmail = "";
      event.developerName = bot.name;
      event.developerKind = "bot";
      // Awaited for the same reason as the org link below (DEV-68).
      await upsertBotDeveloper(sql, bot);
    } else {
      event.developerId = computeDeveloperId(authUser.email);
      event.developerEmail = authUser.email;
      event.developerName =
        authUser.name && authUser.name.length > 0 ? authUser.name : "Developer";

      await upsertDeveloper(sql, event.developerId, event.developerName, event.developerEmail ?? "");

      // Auto-link the canonical developer to the API key owner's org.
      // DEV-68: await the org link before any code that queries
      // organization_developer (privacy_mode_activated logging below and the
      // broadcast fan-out in runPostInsertHandlers). Otherwise the very first
      // event from a brand-new developerId is persisted but not broadcast
      // because the link insert hasn't landed when the lookup runs.
      // Errors are still caught so a failed link does not abort ingestion.
      await autoLinkDeveloperToOrg(sql, apiKeyUserId, event.developerId)
        .catch((err) => console.error("[events] autoLinkDeveloperToOrg failed:", err));
      // autoLinkUserToDeveloper is not on the broadcast critical path; keep
      // it fire-and-forget so we don't add an extra round-trip per event.
      autoLinkUserToDeveloper(sql, apiKeyUserId, event.developerId)
        .catch((err) => console.error("[events] autoLinkUserToDeveloper failed:", err));
    }

    // Check if this event is reactivating an ended session (e.g. after backend restart)
    const [existingSession] = await sql`SELECT status, developer_id FROM sessions WHERE id = ${event.sessionId}`;
    // Session ids are client-supplied: never let one API key act on a session
    // owned by another developer (create/reactivate, end, append events).
    if (existingSession && (existingSession as any).developer_id !== event.developerId) {
      return c.json({ error: "Session belongs to another developer" }, 403);
    }
    const wasEnded = (existingSession as any)?.status === "ended";

    // Only create/reactivate sessions on explicit session.start or when
    // no session record exists yet.
    const permissionMode = event.eventType === "session.start"
      ? (event.payload as { permissionMode?: string }).permissionMode ?? null
      : null;
    const privacyMode = event.eventType === "session.start"
      ? (event.payload as { privacyMode?: string }).privacyMode ?? null
      : null;
    // DEV-93: capture Claude Code model id from session.start payload so the
    // session row records which model the session ran under.
    const model = event.eventType === "session.start"
      ? (event.payload as { model?: string }).model ?? null
      : null;
    const gitBranch = event.eventType === "session.start" && privacyMode !== "private"
      ? (event.payload as { gitBranch?: string }).gitBranch ?? null
      : null;
    const shouldCreateOrReactivate = !existingSession || wasEnded || event.eventType === "session.start";
    if (shouldCreateOrReactivate) {
      await createSession(sql, event.sessionId, event.developerId, event.projectPath, event.projectName, permissionMode, privacyMode, CURRENT_SALT_VERSION, model, gitBranch);
    }

    // DEV-76: Defense-in-depth — never persist a `salt` value into events.payload.
    // The plugin (DEV-74) MUST NOT include it; this scrub guards against
    // accidental future regressions. salt_version IS allowed to flow through.
    if (event.payload && typeof event.payload === "object" && "salt" in (event.payload as Record<string, unknown>)) {
      delete (event.payload as Record<string, unknown>).salt;
    }

    // Log ethics event when privacy mode is activated
    if (event.eventType === "session.start" && privacyMode === "private") {
      const orgIds = await sql`SELECT organization_id FROM organization_developer WHERE developer_id = ${event.developerId}`;
      for (const row of orgIds as any[]) {
        logEthicsEvent(sql, row.organization_id, "privacy_mode_activated", {
          session_id: event.sessionId,
        });
      }
    }

    // Track what to broadcast — we emit AFTER insertEvent so that
    // getActiveAgents() finds recently-inserted agent events when
    // the frontend refetches in response to the broadcast.
    let broadcastSessionActive = false;
    let broadcastSessionEnded = false;

    if (shouldCreateOrReactivate && (event.eventType === "session.start" || wasEnded)) {
      broadcastSessionActive = true;
    } else if (event.eventType === "session.end") {
      const endReason = (event.payload as { endReason?: string }).endReason;
      const isContinuation = ["clear", "resume", "compact"].includes(endReason ?? "");

      if (!isContinuation) {
        await endSession(sql, event.sessionId, event.developerId);
        broadcastSessionEnded = true;
      }
    }

    // DEV-76: precompute the salt response for session.start so we can return
    // it even when the event itself is a duplicate (plugin retries must still
    // be able to pin the salt for the rest of the session). The salt is
    // resolved from the API-key-owner's active org (or the cookie session
    // for dashboard-driven flows) and never persisted.
    const sessionCtx = c.get("session" as never) as { activeOrganizationId?: string } | undefined;
    const sessionStartSalt =
      event.eventType === "session.start" && sessionCtx?.activeOrganizationId
        ? { salt: deriveOrgSalt(sessionCtx.activeOrganizationId), salt_version: CURRENT_SALT_VERSION }
        : null;

    const { stored } = await insertEvent(sql, event);

    // Idempotency: if a previous request already stored this event id, treat
    // this call as a no-op. Skip broadcasts, snapshots, and ethics-stripped
    // logging so a retried event does not double-fire side effects.
    // Pre-insert side effects above (createSession, upsertDeveloper, ethics
    // privacy_mode_activated) are already idempotent in their own right.
    if (!stored) {
      return c.json({ ok: true, duplicate: true, ...(sessionStartSalt ?? {}) });
    }

    // Run shared post-insert handlers (broadcasts, compaction, snapshots, friction)
    const { devOrgs, nudge } = await runPostInsertHandlers(event, {
      sessionCreatedOrReactivated: broadcastSessionActive,
      sessionEnded: broadcastSessionEnded,
    });

    // Log ethics event when sensitive fields were stripped from broadcast
    const rawPayload = event.payload as Record<string, unknown>;
    const hadSensitiveFields = "promptText" in rawPayload || "toolInput" in rawPayload || "responseText" in rawPayload;
    if (hadSensitiveFields && devOrgs.length > 0) {
      const strippedFields = ["promptText", "toolInput", "responseText"].filter((f) => f in rawPayload);
      for (const row of devOrgs as any[]) {
        logEthicsEvent(sql, row.organization_id, "sensitive_fields_stripped", {
          fields: strippedFields,
          event_type: event.eventType,
        });
      }
    }

    // Capture CLAUDE.md files on session start (uses privacyMode from the event payload)
    if (event.eventType === "session.start") {
      const claudeMdFiles = (event.payload as any).claudeMdFiles;
      if (Array.isArray(claudeMdFiles)) {
        for (const row of devOrgs as any[]) {
          for (const file of claudeMdFiles.slice(0, 10)) {
            try {
              await upsertClaudeMdSnapshot(sql, {
                organization_id: row.organization_id,
                project_name: event.projectName,
                project_path: event.projectPath,
                content_hash: file.hash,
                content_size: file.size,
                content_text: privacyMode === "private" ? null : (file.content ?? null),
                session_id: event.sessionId,
                developer_id: event.developerId,
              });
            } catch {
              // Ignore snapshot errors — don't block event ingestion
            }
          }
        }
      }
    }

    // DEV-76: hand the plugin the per-org salt + version on session.start.
    // Salt is in-memory only — never persisted to events.payload, the
    // session row, or any audit log. Computed before insertEvent so that
    // duplicate (idempotent) retries also return it.
    return c.json({
      ok: true,
      ...(sessionStartSalt ?? {}),
      ...(nudge ? { nudge } : {}),
    });
  });

  app.get("/recent", async (c) => {
    const limit = clampInt(c.req.query("limit"), 50, 500);
    const devIds = c.get("orgDeveloperIds" as never) as string[] | undefined;
    const rows = await getRecentEvents(sql, limit, devIds);
    const viewerDevIds = await getViewerDevIds(sql, c);
    const events = (rows as any[]).map((row: any) => redactEvent({
      id: row.id,
      timestamp: row.created_at,
      sessionId: row.session_id,
      developerId: row.developer_id ?? "",
      developerName: row.developer_name,
      developerEmail: row.developer_email,
      developerKind: row.developer_kind ?? "human",
      projectPath: row.project_path ?? "",
      projectName: row.project_name,
      eventType: row.event_type,
      payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
    }, visibilityForRow(row, viewerDevIds)));
    return c.json(events);
  });

  // --- HTTP Hook Endpoint ---
  // Accepts raw Claude Code hook JSON and normalizes it into a DevscopeEvent.
  // Supports all event types that can be sent via HTTP hooks.
  const hookEventMap: Record<string, string> = {
    "notification": "notification",
    "task.completed": "task.completed",
    "permission.request": "permission.request",
    "worktree.create": "worktree.create",
    "worktree.remove": "worktree.remove",
    "config.change": "config.change",
    "teammate.idle": "teammate.idle",
    "compact.complete": "compact.complete",
    "elicitation.request": "elicitation.request",
    "elicitation.response": "elicitation.response",
    "instructions.loaded": "instructions.loaded",
  };

  // Map snake_case hook fields to camelCase payload fields per event type
  function normalizeHookPayload(eventType: string, raw: Record<string, unknown>): Record<string, unknown> {
    switch (eventType) {
      case "notification":
        return {
          notificationType: raw.notification_type ?? raw.notificationType ?? "info",
          title: raw.title ?? "",
          message: typeof raw.message === "string" ? raw.message.slice(0, 100) : "",
        };
      case "task.completed":
        return {
          taskId: raw.task_id ?? raw.taskId ?? "",
          taskSubject: raw.task_subject ?? raw.taskSubject ?? "",
          taskDescription: raw.task_description ?? raw.taskDescription ?? "",
          teammateName: raw.teammate_name ?? raw.teammateName ?? "",
          teamName: raw.team_name ?? raw.teamName ?? "",
        };
      case "permission.request":
        return {
          toolName: raw.tool_name ?? raw.toolName ?? "unknown",
        };
      case "worktree.create":
        return {
          worktreeName: raw.name ?? raw.worktreeName ?? "",
        };
      case "worktree.remove":
        return {
          worktreePath: raw.path ?? raw.worktreePath ?? "",
        };
      case "config.change":
        return {
          source: raw.source ?? "",
          filePath: raw.file_path ?? raw.filePath ?? "",
        };
      case "teammate.idle":
        return {
          teammateName: raw.teammate_name ?? raw.teammateName ?? "",
          teamName: raw.team_name ?? raw.teamName ?? "",
          agentId: raw.agent_id ?? raw.agentId ?? undefined,
          idleReason: raw.idle_reason ?? raw.idleReason ?? undefined,
        };
      case "compact.complete":
        return {
          summary: raw.summary ?? undefined,
          tokensBefore: raw.tokens_before ?? raw.tokensBefore ?? undefined,
          tokensAfter: raw.tokens_after ?? raw.tokensAfter ?? undefined,
          reductionPercent: raw.reduction_percent ?? raw.reductionPercent ?? undefined,
        };
      case "elicitation.request":
        return {
          mcpServerName: raw.mcp_server_name ?? raw.mcpServerName ?? "",
          message: raw.message ?? undefined,
        };
      case "elicitation.response":
        return {
          mcpServerName: raw.mcp_server_name ?? raw.mcpServerName ?? "",
          duration: raw.duration ?? undefined,
          responded: raw.responded ?? false,
          response: raw.response ?? undefined,
        };
      case "instructions.loaded":
        return {
          files: raw.files ?? [],
          trigger: raw.trigger ?? "unknown",
        };
      default:
        return raw;
    }
  }

  app.post("/hook", async (c) => {
    const eventParam = c.req.query("event");
    if (!eventParam || !hookEventMap[eventParam]) {
      return c.json({ error: "Missing or invalid 'event' query parameter" }, 400);
    }

    const eventType = hookEventMap[eventParam];

    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    // Derive developer identity from API key owner
    const apiKeyUserId = c.get("apiKeyUserId" as never) as string | undefined;
    const authUser = c.get("user" as never) as { id?: string; name?: string; email?: string } | undefined;
    if (!apiKeyUserId || !authUser?.email) {
      return c.json({ error: "HTTP hooks require API key authentication" }, 401);
    }

    // Require session_id from Claude Code hook input
    const sessionId = body.session_id ?? body.sessionId;
    if (!sessionId || typeof sessionId !== "string") {
      return c.json({ error: "Missing required field 'session_id'. Claude Code hooks must supply session_id for proper session grouping." }, 400);
    }

    // Extract cwd from raw hook JSON
    const cwd = String(body.cwd ?? "");
    const projectName = cwd ? cwd.split("/").pop() ?? "unknown" : "unknown";

    // Single developer-id namespace (DEV-24): synthesize SHA256(email) from
    // the API-key owner's account email. Same derivation as the plugin.
    // A bot key ingests as its bot instead (migration 059).
    const bot = getRequestBot(c);
    const developerEmail = bot ? "" : authUser.email;
    const developerId = bot ? bot.developerId : computeDeveloperId(developerEmail);
    const developerName = bot
      ? bot.name
      : authUser.name && authUser.name.length > 0 ? authUser.name : "Developer";

    // Build the normalized event
    const event: DevscopeEvent = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      sessionId,
      developerId,
      developerName,
      developerEmail,
      ...(bot ? { developerKind: "bot" as const } : {}),
      projectPath: cwd,
      projectName,
      eventType: eventType as any,
      payload: normalizeHookPayload(eventType, body),
    };

    if (bot) {
      await upsertBotDeveloper(sql, bot);
    } else {
      // Upsert developer
      await upsertDeveloper(sql, event.developerId, event.developerName, event.developerEmail ?? "");
      // DEV-68: await the org link before runPostInsertHandlers so the very first
      // event from a brand-new developerId actually broadcasts (the WS fan-out
      // queries organization_developer, which would otherwise be empty on race).
      // Errors are still caught so a failed link does not abort ingestion.
      await autoLinkDeveloperToOrg(sql, apiKeyUserId, event.developerId)
        .catch((err) => console.error("[events/hook] autoLinkDeveloperToOrg failed:", err));
      autoLinkUserToDeveloper(sql, apiKeyUserId, event.developerId)
        .catch((err) => console.error("[events/hook] autoLinkUserToDeveloper failed:", err));
    }

    // Ensure session exists and is active (mirrors main POST / handler behavior)
    const [existingSession] = await sql`SELECT status, developer_id FROM sessions WHERE id = ${event.sessionId}`;
    if (existingSession && (existingSession as any).developer_id !== event.developerId) {
      return c.json({ error: "Session belongs to another developer" }, 403);
    }
    const sessionCreatedOrReactivated = !existingSession || (existingSession as any).status === "ended";
    if (sessionCreatedOrReactivated) {
      await createSession(sql, event.sessionId, event.developerId, event.projectPath, event.projectName, null, null);
    }

    // Insert the event (idempotent: re-sending the same id is a no-op)
    const { stored } = await insertEvent(sql, event);

    if (!stored) {
      return c.json({ ok: true, duplicate: true });
    }

    // Run shared post-insert handlers (broadcasts, compaction, snapshots, friction)
    const { nudge } = await runPostInsertHandlers(event, {
      sessionCreatedOrReactivated,
      sessionEnded: false,
    });

    return c.json({ ok: true, ...(nudge ? { nudge } : {}) });
  });

  return app;
}
