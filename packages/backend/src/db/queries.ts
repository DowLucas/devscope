import type { SQL } from "bun";
import { sql as Sql } from "bun";
import type { DevscopeEvent } from "@devscope/shared";
import type {
  ActivityDataPoint,
  ToolUsageDataPoint,
  SessionStatsDataPoint,
  SessionStatsSummary,
  ProjectActivityDataPoint,
  TeamActivityEntry,
  HourlyDistributionPoint,
  PeriodComparisonResult,
  ToolFailureRatePoint,
  FailureCluster,
  AlertRule,
  AlertEvent,
  TeamHealthData,
  SessionNeedingAttention,
  ProjectDetail,
  ProjectContributor,
  DigestSummary,
  DigestEntry,
  MinuteActivityPoint,
  SkillUsageDataPoint,
  ToolingHealthSummary,
  ToolingHealthTrend,
  EthicsAuditEntry,
  EthicsAuditSummary,
  ConsentOverview,
  DataRequest,
  ConcreteToolDetails,
  TokenUsageSummary,
  TokenUsageOverTime,
} from "@devscope/shared";
import { inList, quoteIds, visibleSessionSql } from "./utils";

export async function upsertDeveloper(
  sql: SQL,
  id: string,
  name: string,
  email: string
) {
  await sql`
    INSERT INTO developers (id, name, email, first_seen, last_seen)
    VALUES (${id}, ${name}, ${email}, NOW(), NOW())
    ON CONFLICT(id) DO UPDATE SET
      name = ${name},
      email = CASE WHEN ${email} != '' THEN ${email} ELSE developers.email END,
      last_seen = NOW()`;
}

export async function createSession(
  sql: SQL,
  id: string,
  developerId: string,
  projectPath: string,
  projectName: string,
  permissionMode: string | null,
  privacyMode: string | null = null,
  saltVersion: number = 1,
  model: string | null = null,
  gitBranch: string | null = null,
) {
  // DEV-76: salt_version is set on first INSERT and intentionally NOT
  // updated on conflict — once a session has been stamped with a version,
  // events recorded against it must keep referencing that version.
  // DEV-93: model is captured from session.start payload. COALESCE on
  // conflict so a later session.start without `model` (older plugin) does
  // not blank out a previously-stamped value.
  await sql`
    INSERT INTO sessions (id, developer_id, project_path, project_name, permission_mode, privacy_mode, salt_version, model, git_branch)
    VALUES (${id}, ${developerId}, ${projectPath}, ${projectName}, ${permissionMode}, ${privacyMode}, ${saltVersion}, ${model}, ${gitBranch})
    ON CONFLICT(id) DO UPDATE SET
      permission_mode = COALESCE(EXCLUDED.permission_mode, sessions.permission_mode),
      privacy_mode = COALESCE(EXCLUDED.privacy_mode, sessions.privacy_mode),
      model = COALESCE(EXCLUDED.model, sessions.model),
      git_branch = COALESCE(EXCLUDED.git_branch, sessions.git_branch),
      status = 'active',
      ended_at = NULL
    WHERE sessions.developer_id = EXCLUDED.developer_id`;
}

/**
 * End a session. When `developerId` is given (ingestion paths, where the id is
 * client-supplied) the update only applies if that developer owns the session.
 * Internal jobs (stale cleanup) omit it.
 */
export async function endSession(sql: SQL, id: string, developerId?: string) {
  if (developerId !== undefined) {
    await sql`UPDATE sessions SET status = 'ended', ended_at = NOW() WHERE id = ${id} AND developer_id = ${developerId}`;
    return;
  }
  await sql`UPDATE sessions SET status = 'ended', ended_at = NOW() WHERE id = ${id}`;
}

/**
 * Insert an event idempotently.
 *
 * Re-sending an event with an id that already exists in `events` is a no-op
 * at the DB layer: the row is left untouched and `{ stored: false }` is
 * returned so callers can skip post-insert side-effects (broadcasts,
 * snapshots) and the plugin can clear its retry buffer for that id.
 *
 * Idempotency is guaranteed by `events.id PRIMARY KEY` + `ON CONFLICT DO
 * NOTHING`. `RETURNING id` produces zero rows on conflict.
 */
export async function insertEvent(sql: SQL, event: DevscopeEvent): Promise<{ stored: boolean }> {
  const payload = event.payload ?? {};
  const rows = await sql`
    INSERT INTO events (id, session_id, event_type, payload, created_at)
    VALUES (${event.id}, ${event.sessionId}, ${event.eventType}, ${payload}::jsonb, ${event.timestamp}::timestamptz)
    ON CONFLICT (id) DO NOTHING
    RETURNING id`;
  return { stored: (rows as unknown[]).length > 0 };
}

export async function getActiveAgents(sql: SQL) {
  return await sql`
    SELECT
      e.payload->>'agentId'   AS agent_id,
      e.payload->>'agentType' AS agent_type,
      e.payload->>'description' AS description,
      e.payload->>'model' AS model,
      e.session_id,
      e.created_at AS started_at
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.event_type = 'agent.start'
      AND s.status = 'active'
      AND e.payload->>'agentId' IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM events stop
        WHERE stop.event_type = 'agent.stop'
          AND stop.session_id = e.session_id
          AND stop.payload->>'agentId' = e.payload->>'agentId'
      )
    ORDER BY e.created_at ASC`;
}

export async function getActiveSessions(sql: SQL, developerIds?: string[]) {
  if (developerIds !== undefined) {
    return await sql`
      SELECT s.*, d.name as developer_name, d.email as developer_email, d.kind as developer_kind, d.share_details as owner_share_details,
        LEAST((SELECT MAX(e.created_at) FROM events e WHERE e.session_id = s.id), NOW()) as last_event_at,
      (SELECT COUNT(*)::INT FROM events e
       WHERE e.session_id = s.id AND e.event_type IN ('tool.complete', 'tool.fail')) as tool_calls,
      (SELECT COUNT(*)::INT FROM events e
       WHERE e.session_id = s.id AND e.event_type = 'tool.fail') as tool_failures
      FROM sessions s
      JOIN developers d ON s.developer_id = d.id
      WHERE s.status = 'active' AND s.developer_id IN (${inList(developerIds)})
      ORDER BY s.started_at DESC`;
  }
  return await sql`
    SELECT s.*, d.name as developer_name, d.email as developer_email, d.kind as developer_kind, d.share_details as owner_share_details,
      LEAST((SELECT MAX(e.created_at) FROM events e WHERE e.session_id = s.id), NOW()) as last_event_at,
      (SELECT COUNT(*)::INT FROM events e
       WHERE e.session_id = s.id AND e.event_type IN ('tool.complete', 'tool.fail')) as tool_calls,
      (SELECT COUNT(*)::INT FROM events e
       WHERE e.session_id = s.id AND e.event_type = 'tool.fail') as tool_failures
    FROM sessions s
    JOIN developers d ON s.developer_id = d.id
    WHERE s.status = 'active'
    ORDER BY s.started_at DESC`;
}

export async function getAllDevelopers(sql: SQL, developerIds?: string[]) {
  if (developerIds !== undefined) {
    return await sql`
      SELECT d.*,
        (SELECT COUNT(*)::INT FROM sessions WHERE developer_id = d.id AND status = 'active') as active_sessions
      FROM developers d
      WHERE d.id IN (${inList(developerIds)})
      ORDER BY d.last_seen DESC`;
  }
  return await sql`
    SELECT d.*,
      (SELECT COUNT(*)::INT FROM sessions WHERE developer_id = d.id AND status = 'active') as active_sessions
    FROM developers d
    ORDER BY d.last_seen DESC`;
}

export async function getRecentEvents(sql: SQL, limit: number = 50, developerIds?: string[]) {
  if (developerIds !== undefined) {
    return await sql`
      SELECT e.*, s.developer_id, s.project_path, s.project_name, s.privacy_mode,
             d.name as developer_name, d.email as developer_email, d.kind as developer_kind, d.share_details as owner_share_details
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      JOIN developers d ON s.developer_id = d.id
      WHERE s.developer_id IN (${inList(developerIds)})
      ORDER BY e.created_at DESC
      LIMIT ${limit}`;
  }
  return await sql`
    SELECT e.*, s.developer_id, s.project_path, s.project_name, s.privacy_mode,
           d.name as developer_name, d.email as developer_email, d.kind as developer_kind, d.share_details as owner_share_details
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    JOIN developers d ON s.developer_id = d.id
    ORDER BY e.created_at DESC
    LIMIT ${limit}`;
}

export async function getSessionEvents(sql: SQL, sessionId: string) {
  return await sql`
    SELECT * FROM events WHERE session_id = ${sessionId} ORDER BY created_at ASC`;
}

export async function getStaleActiveSessions(sql: SQL, thresholdMinutes: number) {
  return await sql`
    SELECT s.*, d.name as developer_name, d.email as developer_email, d.kind as developer_kind, d.share_details as owner_share_details
    FROM sessions s
    JOIN developers d ON s.developer_id = d.id
    WHERE s.status = 'active'
      AND COALESCE(
        (SELECT MAX(e.created_at) FROM events e WHERE e.session_id = s.id),
        s.started_at
      ) < NOW() - make_interval(mins => ${thresholdMinutes})`;
}

export async function getAllSessions(sql: SQL, limit: number = 50, developerIds?: string[]) {
  if (developerIds !== undefined) {
    return await sql`
      SELECT s.*, d.name as developer_name, d.email as developer_email, d.kind as developer_kind, d.share_details as owner_share_details,
        (SELECT COUNT(*)::INT FROM events WHERE session_id = s.id) as event_count,
        (SELECT COUNT(*)::INT FROM events
         WHERE session_id = s.id
           AND event_type = 'session.start'
           AND (payload->>'continued')::boolean = true) as context_clear_count
      FROM sessions s
      JOIN developers d ON s.developer_id = d.id
      WHERE s.developer_id IN (${inList(developerIds)})
      ORDER BY s.started_at DESC
      LIMIT ${limit}`;
  }
  return await sql`
    SELECT s.*, d.name as developer_name, d.email as developer_email, d.kind as developer_kind, d.share_details as owner_share_details,
      (SELECT COUNT(*)::INT FROM events WHERE session_id = s.id) as event_count,
      (SELECT COUNT(*)::INT FROM events
       WHERE session_id = s.id
         AND event_type = 'session.start'
         AND (payload->>'continued')::boolean = true) as context_clear_count
    FROM sessions s
    JOIN developers d ON s.developer_id = d.id
    ORDER BY s.started_at DESC
    LIMIT ${limit}`;
}

// --- Session Detail ---

export async function getSessionDetail(sql: SQL, sessionId: string) {
  const [session] = await sql`
    SELECT s.*, d.name as developer_name, d.email as developer_email, d.kind as developer_kind, d.share_details as owner_share_details,
      (SELECT COUNT(*)::INT FROM events WHERE session_id = s.id) as event_count
    FROM sessions s
    JOIN developers d ON s.developer_id = d.id
    WHERE s.id = ${sessionId}`;

  if (!session) return null;

  const events = await sql`
    SELECT * FROM events WHERE session_id = ${sessionId} ORDER BY created_at ASC`;

  return { session, events };
}

// --- Insights aggregation queries ---

export async function getDeveloperActivityOverTime(
  sql: SQL,
  developerId?: string,
  days: number = 30,
  developerIds?: string[]
): Promise<ActivityDataPoint[]> {
  // Filter sessions first to reduce the JOIN scan
  if (developerId) {
    return (await sql`
      SELECT
        e.created_at::DATE as day,
        COUNT(*)::INT as total_events,
        COUNT(DISTINCT e.session_id)::INT as sessions,
        SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
        SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls
      FROM events e
      WHERE e.created_at >= NOW() - make_interval(days => ${days})
        AND e.session_id IN (SELECT id FROM sessions WHERE developer_id = ${developerId})
      GROUP BY e.created_at::DATE
      ORDER BY day ASC`) as ActivityDataPoint[];
  }
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        e.created_at::DATE as day,
        COUNT(*)::INT as total_events,
        COUNT(DISTINCT e.session_id)::INT as sessions,
        SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
        SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls
      FROM events e
      WHERE e.created_at >= NOW() - make_interval(days => ${days})
        AND e.session_id IN (SELECT id FROM sessions WHERE developer_id IN (${inList(developerIds)}))
      GROUP BY e.created_at::DATE
      ORDER BY day ASC`) as ActivityDataPoint[];
  }
  // No developer filter — skip JOIN entirely
  return (await sql`
    SELECT
      e.created_at::DATE as day,
      COUNT(*)::INT as total_events,
      COUNT(DISTINCT e.session_id)::INT as sessions,
      SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
      SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls
    FROM events e
    WHERE e.created_at >= NOW() - make_interval(days => ${days})
    GROUP BY e.created_at::DATE
    ORDER BY day ASC`) as ActivityDataPoint[];
}

export async function getToolUsageBreakdown(
  sql: SQL,
  developerId?: string,
  days: number = 30,
  developerIds?: string[]
): Promise<ToolUsageDataPoint[]> {
  if (developerId) {
    return (await sql`
      SELECT
        e.payload->>'toolName' as tool_name,
        SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
        SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
        COUNT(*)::INT as total
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.event_type IN ('tool.complete', 'tool.fail')
        AND e.payload->>'toolName' IS NOT NULL
        AND e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id = ${developerId}
      GROUP BY tool_name
      ORDER BY total DESC
      LIMIT 15`) as ToolUsageDataPoint[];
  }
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        e.payload->>'toolName' as tool_name,
        SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
        SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
        COUNT(*)::INT as total
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.event_type IN ('tool.complete', 'tool.fail')
        AND e.payload->>'toolName' IS NOT NULL
        AND e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})
      GROUP BY tool_name
      ORDER BY total DESC
      LIMIT 15`) as ToolUsageDataPoint[];
  }
  return (await sql`
    SELECT
      e.payload->>'toolName' as tool_name,
      SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
      SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
      COUNT(*)::INT as total
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.event_type IN ('tool.complete', 'tool.fail')
      AND e.payload->>'toolName' IS NOT NULL
      AND e.created_at >= NOW() - make_interval(days => ${days})
    GROUP BY tool_name
    ORDER BY total DESC
    LIMIT 15`) as ToolUsageDataPoint[];
}

export async function getConcreteToolDetails(
  sql: SQL,
  days: number = 30,
  developerIds?: string[]
): Promise<ConcreteToolDetails> {
  const devFilter = developerIds !== undefined;

  const [bashSubs, fileExts, topFiles, topDirs, searchPats, skillUse] = await Promise.all([
    // 1. Top Bash subcommands (available in all privacy modes via toolSubcommand)
    devFilter
      ? sql`
        SELECT
          e.payload->>'toolSubcommand' as subcommand,
          COUNT(*)::INT as count,
          ROUND(
            (SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::FLOAT /
            GREATEST(COUNT(*), 1))::NUMERIC, 3
          )::FLOAT as success_rate
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' = 'Bash'
          AND e.payload->>'toolSubcommand' IS NOT NULL
          AND e.payload->>'toolSubcommand' != ''
          AND e.created_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id IN (${inList(developerIds!)})
        GROUP BY subcommand
        ORDER BY count DESC
        LIMIT 20`
      : sql`
        SELECT
          e.payload->>'toolSubcommand' as subcommand,
          COUNT(*)::INT as count,
          ROUND(
            (SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::FLOAT /
            GREATEST(COUNT(*), 1))::NUMERIC, 3
          )::FLOAT as success_rate
        FROM events e
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' = 'Bash'
          AND e.payload->>'toolSubcommand' IS NOT NULL
          AND e.payload->>'toolSubcommand' != ''
          AND e.created_at >= NOW() - make_interval(days => ${days})
        GROUP BY subcommand
        ORDER BY count DESC
        LIMIT 20`,

    // 2. File extensions by tool (Read/Write/Edit)
    devFilter
      ? sql`
        SELECT
          e.payload->>'toolSubcommand' as extension,
          e.payload->>'toolName' as tool_name,
          COUNT(*)::INT as count
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' IN ('Read', 'Write', 'Edit')
          AND e.payload->>'toolSubcommand' IS NOT NULL
          AND e.payload->>'toolSubcommand' != ''
          AND e.created_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id IN (${inList(developerIds!)})
        GROUP BY extension, tool_name
        ORDER BY count DESC
        LIMIT 20`
      : sql`
        SELECT
          e.payload->>'toolSubcommand' as extension,
          e.payload->>'toolName' as tool_name,
          COUNT(*)::INT as count
        FROM events e
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' IN ('Read', 'Write', 'Edit')
          AND e.payload->>'toolSubcommand' IS NOT NULL
          AND e.payload->>'toolSubcommand' != ''
          AND e.created_at >= NOW() - make_interval(days => ${days})
        GROUP BY extension, tool_name
        ORDER BY count DESC
        LIMIT 20`,

    // 3. Top file paths (exclude private sessions for privacy)
    devFilter
      ? sql`
        SELECT
          e.payload->'toolInput'->>'file_path' as file_path,
          e.payload->>'toolName' as tool_name,
          COUNT(*)::INT as count
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' IN ('Read', 'Write', 'Edit')
          AND e.payload->'toolInput'->>'file_path' IS NOT NULL
          AND s.privacy_mode IS DISTINCT FROM 'private'
          AND e.created_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id IN (${inList(developerIds!)})
        GROUP BY file_path, tool_name
        ORDER BY count DESC
        LIMIT 20`
      : sql`
        SELECT
          e.payload->'toolInput'->>'file_path' as file_path,
          e.payload->>'toolName' as tool_name,
          COUNT(*)::INT as count
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' IN ('Read', 'Write', 'Edit')
          AND e.payload->'toolInput'->>'file_path' IS NOT NULL
          AND s.privacy_mode IS DISTINCT FROM 'private'
          AND e.created_at >= NOW() - make_interval(days => ${days})
        GROUP BY file_path, tool_name
        ORDER BY count DESC
        LIMIT 20`,

    // 4. Top directories from Glob paths (exclude private sessions)
    devFilter
      ? sql`
        SELECT
          e.payload->'toolInput'->>'path' as directory,
          COUNT(*)::INT as count
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' = 'Glob'
          AND e.payload->'toolInput'->>'path' IS NOT NULL
          AND s.privacy_mode IS DISTINCT FROM 'private'
          AND e.created_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id IN (${inList(developerIds!)})
        GROUP BY directory
        ORDER BY count DESC
        LIMIT 15`
      : sql`
        SELECT
          e.payload->'toolInput'->>'path' as directory,
          COUNT(*)::INT as count
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' = 'Glob'
          AND e.payload->'toolInput'->>'path' IS NOT NULL
          AND s.privacy_mode IS DISTINCT FROM 'private'
          AND e.created_at >= NOW() - make_interval(days => ${days})
        GROUP BY directory
        ORDER BY count DESC
        LIMIT 15`,

    // 5. Top search patterns from Grep/Glob (exclude private sessions)
    devFilter
      ? sql`
        SELECT
          e.payload->'toolInput'->>'pattern' as pattern,
          COUNT(*)::INT as count
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' IN ('Grep', 'Glob')
          AND e.payload->'toolInput'->>'pattern' IS NOT NULL
          AND s.privacy_mode IS DISTINCT FROM 'private'
          AND e.created_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id IN (${inList(developerIds!)})
        GROUP BY pattern
        ORDER BY count DESC
        LIMIT 15`
      : sql`
        SELECT
          e.payload->'toolInput'->>'pattern' as pattern,
          COUNT(*)::INT as count
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' IN ('Grep', 'Glob')
          AND e.payload->'toolInput'->>'pattern' IS NOT NULL
          AND s.privacy_mode IS DISTINCT FROM 'private'
          AND e.created_at >= NOW() - make_interval(days => ${days})
        GROUP BY pattern
        ORDER BY count DESC
        LIMIT 15`,

    // 6. Skill usage
    devFilter
      ? sql`
        SELECT
          e.payload->'toolInput'->>'skill' as skill,
          COUNT(*)::INT as count
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' = 'Skill'
          AND e.payload->'toolInput'->>'skill' IS NOT NULL
          AND e.created_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id IN (${inList(developerIds!)})
        GROUP BY skill
        ORDER BY count DESC
        LIMIT 10`
      : sql`
        SELECT
          e.payload->'toolInput'->>'skill' as skill,
          COUNT(*)::INT as count
        FROM events e
        WHERE e.event_type IN ('tool.complete', 'tool.fail')
          AND e.payload->>'toolName' = 'Skill'
          AND e.payload->'toolInput'->>'skill' IS NOT NULL
          AND e.created_at >= NOW() - make_interval(days => ${days})
        GROUP BY skill
        ORDER BY count DESC
        LIMIT 10`,
  ]);

  return {
    bash_subcommands: (bashSubs as any[]).map(r => ({
      subcommand: r.subcommand,
      count: r.count,
      success_rate: r.success_rate,
    })),
    file_extensions: (fileExts as any[]).map(r => ({
      extension: r.extension,
      tool_name: r.tool_name,
      count: r.count,
    })),
    top_files: (topFiles as any[]).map(r => ({
      file_path: r.file_path,
      tool_name: r.tool_name,
      count: r.count,
    })),
    top_directories: (topDirs as any[]).map(r => ({
      directory: r.directory,
      count: r.count,
    })),
    search_patterns: (searchPats as any[]).map(r => ({
      pattern: r.pattern,
      count: r.count,
    })),
    skill_usage: (skillUse as any[]).map(r => ({
      skill: r.skill,
      count: r.count,
    })),
  };
}

export async function getSkillUsageBreakdown(
  sql: SQL,
  developerId?: string,
  days: number = 30,
  developerIds?: string[]
): Promise<SkillUsageDataPoint[]> {
  if (developerId) {
    return (await sql`
      SELECT
        e.payload->'toolInput'->>'skill' as skill_name,
        SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
        SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
        COUNT(*)::INT as total,
        COALESCE(AVG(CASE WHEN (e.payload->>'durationMs')::numeric > 0
          THEN (e.payload->>'durationMs')::numeric END), 0)::INT as avg_duration_ms
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.event_type IN ('tool.complete', 'tool.fail')
        AND e.payload->>'toolName' = 'Skill'
        AND e.payload->'toolInput'->>'skill' IS NOT NULL
        AND e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id = ${developerId}
      GROUP BY skill_name
      ORDER BY total DESC
      LIMIT 20`) as SkillUsageDataPoint[];
  }
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        e.payload->'toolInput'->>'skill' as skill_name,
        SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
        SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
        COUNT(*)::INT as total,
        COALESCE(AVG(CASE WHEN (e.payload->>'durationMs')::numeric > 0
          THEN (e.payload->>'durationMs')::numeric END), 0)::INT as avg_duration_ms
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.event_type IN ('tool.complete', 'tool.fail')
        AND e.payload->>'toolName' = 'Skill'
        AND e.payload->'toolInput'->>'skill' IS NOT NULL
        AND e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})
      GROUP BY skill_name
      ORDER BY total DESC
      LIMIT 20`) as SkillUsageDataPoint[];
  }
  return (await sql`
    SELECT
      e.payload->'toolInput'->>'skill' as skill_name,
      SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
      SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
      COUNT(*)::INT as total,
      COALESCE(AVG(CASE WHEN (e.payload->>'durationMs')::numeric > 0
        THEN (e.payload->>'durationMs')::numeric END), 0)::INT as avg_duration_ms
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.event_type IN ('tool.complete', 'tool.fail')
      AND e.payload->>'toolName' = 'Skill'
      AND e.payload->'toolInput'->>'skill' IS NOT NULL
      AND e.created_at >= NOW() - make_interval(days => ${days})
    GROUP BY skill_name
    ORDER BY total DESC
    LIMIT 20`) as SkillUsageDataPoint[];
}

export async function getSessionStats(
  sql: SQL,
  developerId?: string,
  days: number = 30,
  developerIds?: string[]
): Promise<SessionStatsDataPoint[]> {
  if (developerId) {
    return (await sql`
      SELECT
        s.started_at::DATE as day,
        COUNT(*)::INT as session_count,
        ROUND(AVG(
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE NULL
          END
        )::NUMERIC, 1)::FLOAT as avg_duration_minutes,
        ROUND(SUM(
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE 0
          END
        )::NUMERIC, 1)::FLOAT as total_duration_minutes
      FROM sessions s
      WHERE s.started_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id = ${developerId}
      GROUP BY s.started_at::DATE
      ORDER BY day ASC`) as SessionStatsDataPoint[];
  }
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        s.started_at::DATE as day,
        COUNT(*)::INT as session_count,
        ROUND(AVG(
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE NULL
          END
        )::NUMERIC, 1)::FLOAT as avg_duration_minutes,
        ROUND(SUM(
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE 0
          END
        )::NUMERIC, 1)::FLOAT as total_duration_minutes
      FROM sessions s
      WHERE s.started_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})
      GROUP BY s.started_at::DATE
      ORDER BY day ASC`) as SessionStatsDataPoint[];
  }
  return (await sql`
    SELECT
      s.started_at::DATE as day,
      COUNT(*)::INT as session_count,
      ROUND(AVG(
        CASE WHEN s.ended_at IS NOT NULL
          THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
          ELSE NULL
        END
      )::NUMERIC, 1)::FLOAT as avg_duration_minutes,
      ROUND(SUM(
        CASE WHEN s.ended_at IS NOT NULL
          THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
          ELSE 0
        END
      )::NUMERIC, 1)::FLOAT as total_duration_minutes
    FROM sessions s
    WHERE s.started_at >= NOW() - make_interval(days => ${days})
    GROUP BY s.started_at::DATE
    ORDER BY day ASC`) as SessionStatsDataPoint[];
}

export async function getSessionStatsSummary(
  sql: SQL,
  developerId?: string,
  days: number = 30,
  developerIds?: string[]
): Promise<SessionStatsSummary> {
  let result: SessionStatsSummary | undefined;
  if (developerId) {
    [result] = await sql`
      SELECT
        COUNT(*)::INT as total_sessions,
        ROUND(AVG(
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE NULL
          END
        )::NUMERIC, 1)::FLOAT as avg_duration_minutes,
        COUNT(DISTINCT s.started_at::DATE)::INT as active_days,
        COUNT(DISTINCT s.developer_id)::INT as unique_developers
      FROM sessions s
      WHERE s.started_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id = ${developerId}`;
  } else if (developerIds !== undefined) {
    [result] = await sql`
      SELECT
        COUNT(*)::INT as total_sessions,
        ROUND(AVG(
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE NULL
          END
        )::NUMERIC, 1)::FLOAT as avg_duration_minutes,
        COUNT(DISTINCT s.started_at::DATE)::INT as active_days,
        COUNT(DISTINCT s.developer_id)::INT as unique_developers
      FROM sessions s
      WHERE s.started_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})`;
  } else {
    [result] = await sql`
      SELECT
        COUNT(*)::INT as total_sessions,
        ROUND(AVG(
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE NULL
          END
        )::NUMERIC, 1)::FLOAT as avg_duration_minutes,
        COUNT(DISTINCT s.started_at::DATE)::INT as active_days,
        COUNT(DISTINCT s.developer_id)::INT as unique_developers
      FROM sessions s
      WHERE s.started_at >= NOW() - make_interval(days => ${days})`;
  }

  return result ?? {
    total_sessions: 0,
    avg_duration_minutes: 0,
    active_days: 0,
    unique_developers: 0,
  };
}

export async function getProjectActivity(
  sql: SQL,
  developerId?: string,
  days: number = 30,
  developerIds?: string[],
  viewerDevIds: string[] = []
): Promise<ProjectActivityDataPoint[]> {
  // Team view: projects of sessions the viewer may not see pool under NULL.
  const visible = visibleSessionSql(viewerDevIds);
  if (developerId) {
    return (await sql`
      SELECT
        ss.project_name,
        ss.project_path,
        COUNT(*)::INT as session_count,
        SUM(ss.event_count)::INT as event_count,
        ROUND(SUM(ss.duration_min)::NUMERIC, 1)::FLOAT as total_minutes
      FROM (
        SELECT
          s.id,
          s.project_name,
          s.project_path,
          COUNT(e.id)::INT as event_count,
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE 0
          END as duration_min
        FROM sessions s
        LEFT JOIN events e ON e.session_id = s.id
        WHERE s.started_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id = ${developerId}
        GROUP BY s.id
      ) ss
      GROUP BY ss.project_name, ss.project_path
      ORDER BY event_count DESC
      LIMIT 10`) as ProjectActivityDataPoint[];
  }
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        ss.project_name,
        ss.project_path,
        COUNT(*)::INT as session_count,
        SUM(ss.event_count)::INT as event_count,
        ROUND(SUM(ss.duration_min)::NUMERIC, 1)::FLOAT as total_minutes
      FROM (
        SELECT
          s.id,
          CASE WHEN ${visible} THEN s.project_name END AS project_name,
          CASE WHEN ${visible} THEN s.project_path END AS project_path,
          COUNT(e.id)::INT as event_count,
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE 0
          END as duration_min
        FROM sessions s
        LEFT JOIN events e ON e.session_id = s.id
        WHERE s.started_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id IN (${inList(developerIds)})
        GROUP BY s.id
      ) ss
      GROUP BY ss.project_name, ss.project_path
      ORDER BY event_count DESC
      LIMIT 10`) as ProjectActivityDataPoint[];
  }
  return (await sql`
    SELECT
      ss.project_name,
      ss.project_path,
      COUNT(*)::INT as session_count,
      SUM(ss.event_count)::INT as event_count,
      ROUND(SUM(ss.duration_min)::NUMERIC, 1)::FLOAT as total_minutes
    FROM (
      SELECT
        s.id,
        CASE WHEN ${visible} THEN s.project_name END AS project_name,
        CASE WHEN ${visible} THEN s.project_path END AS project_path,
        COUNT(e.id)::INT as event_count,
        CASE WHEN s.ended_at IS NOT NULL
          THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
          ELSE 0
        END as duration_min
      FROM sessions s
      LEFT JOIN events e ON e.session_id = s.id
      WHERE s.started_at >= NOW() - make_interval(days => ${days})
      GROUP BY s.id
    ) ss
    GROUP BY ss.project_name, ss.project_path
    ORDER BY event_count DESC
    LIMIT 10`) as ProjectActivityDataPoint[];
}

/** Team-level activity summary — aggregates only, no per-developer breakdown. */
export async function getTeamActivitySummary(
  sql: SQL,
  days: number = 30,
  developerIds?: string[]
): Promise<TeamActivityEntry> {
  if (developerIds !== undefined) {
    const [row] = await sql`
      SELECT
        COUNT(DISTINCT s.id)::INT as total_sessions,
        COUNT(e.id)::INT as total_events,
        SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as total_prompts,
        SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::INT as total_tool_calls,
        COUNT(DISTINCT s.developer_id)::INT as active_developers
      FROM sessions s
      LEFT JOIN events e ON e.session_id = s.id
      WHERE s.started_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})`;

    return {
      total_sessions: (row as any)?.total_sessions ?? 0,
      total_events: (row as any)?.total_events ?? 0,
      total_prompts: (row as any)?.total_prompts ?? 0,
      total_tool_calls: (row as any)?.total_tool_calls ?? 0,
      active_developers: (row as any)?.active_developers ?? 0,
    };
  }
  const [row] = await sql`
    SELECT
      COUNT(DISTINCT s.id)::INT as total_sessions,
      COUNT(e.id)::INT as total_events,
      SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as total_prompts,
      SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::INT as total_tool_calls,
      COUNT(DISTINCT s.developer_id)::INT as active_developers
    FROM sessions s
    LEFT JOIN events e ON e.session_id = s.id
    WHERE s.started_at >= NOW() - make_interval(days => ${days})`;

  return {
    total_sessions: (row as any)?.total_sessions ?? 0,
    total_events: (row as any)?.total_events ?? 0,
    total_prompts: (row as any)?.total_prompts ?? 0,
    total_tool_calls: (row as any)?.total_tool_calls ?? 0,
    active_developers: (row as any)?.active_developers ?? 0,
    period_days: days,
  };
}

export async function getHourlyDistribution(
  sql: SQL,
  developerId?: string,
  days: number = 30,
  developerIds?: string[]
): Promise<HourlyDistributionPoint[]> {
  if (developerId) {
    return (await sql`
      SELECT
        EXTRACT(HOUR FROM e.created_at)::INT as hour,
        COUNT(*)::INT as event_count
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id = ${developerId}
      GROUP BY EXTRACT(HOUR FROM e.created_at)
      ORDER BY hour ASC`) as HourlyDistributionPoint[];
  }
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        EXTRACT(HOUR FROM e.created_at)::INT as hour,
        COUNT(*)::INT as event_count
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})
      GROUP BY EXTRACT(HOUR FROM e.created_at)
      ORDER BY hour ASC`) as HourlyDistributionPoint[];
  }
  return (await sql`
    SELECT
      EXTRACT(HOUR FROM e.created_at)::INT as hour,
      COUNT(*)::INT as event_count
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.created_at >= NOW() - make_interval(days => ${days})
    GROUP BY EXTRACT(HOUR FROM e.created_at)
    ORDER BY hour ASC`) as HourlyDistributionPoint[];
}

// --- Minute-level Activity (24h) ---

export async function getActivityPerMinute(
  sql: SQL,
  hours: number = 24,
  developerIds?: string[]
): Promise<MinuteActivityPoint[]> {
  // Pick a granularity that keeps the data point count reasonable
  // Use Sql.unsafe for the interval literal since Bun.sql can't parameterize interval values
  const interval = hours <= 6 ? "1 minute" : hours <= 24 ? "1 minute" : hours <= 168 ? "5 minutes" : hours <= 336 ? "15 minutes" : "1 hour";
  const ivl = Sql.unsafe(`'${interval}'::INTERVAL`);

  // Bucket each event once with date_bin and equi-join onto the series. The
  // previous form joined on a date_trunc() range with no time filter, which
  // forced a nested loop of every bucket against the whole events table
  // (~90s for 24h at 940k events). The developer filter belongs inside the
  // CTE: applied after the LEFT JOIN it dropped buckets that held only other
  // orgs' events instead of reporting them as zero.
  if (developerIds !== undefined) {
    return (await sql`
      WITH bounds AS (
        SELECT date_trunc('minute', NOW() - make_interval(hours => ${hours})) AS start
      ),
      binned AS (
        SELECT date_bin(${ivl}, e.created_at, b.start) AS bucket, e.id, e.event_type, e.session_id
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        CROSS JOIN bounds b
        WHERE e.created_at >= b.start
          AND s.developer_id IN (${inList(developerIds)})
      )
      SELECT
        m.minute::TEXT as minute,
        COUNT(x.id)::INT as event_count,
        SUM(CASE WHEN x.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
        SUM(CASE WHEN x.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls,
        COUNT(DISTINCT x.session_id)::INT as sessions
      FROM bounds b
      CROSS JOIN generate_series(b.start, date_trunc('minute', NOW()), ${ivl}) AS m(minute)
      LEFT JOIN binned x ON x.bucket = m.minute
      GROUP BY m.minute
      ORDER BY m.minute ASC`) as MinuteActivityPoint[];
  }

  return (await sql`
    WITH bounds AS (
      SELECT date_trunc('minute', NOW() - make_interval(hours => ${hours})) AS start
    ),
    binned AS (
      SELECT date_bin(${ivl}, e.created_at, b.start) AS bucket, e.id, e.event_type, e.session_id
      FROM events e
      CROSS JOIN bounds b
      WHERE e.created_at >= b.start
    )
    SELECT
      m.minute::TEXT as minute,
      COUNT(x.id)::INT as event_count,
      SUM(CASE WHEN x.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
      SUM(CASE WHEN x.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls,
      COUNT(DISTINCT x.session_id)::INT as sessions
    FROM bounds b
    CROSS JOIN generate_series(b.start, date_trunc('minute', NOW()), ${ivl}) AS m(minute)
    LEFT JOIN binned x ON x.bucket = m.minute
    GROUP BY m.minute
    ORDER BY m.minute ASC`) as MinuteActivityPoint[];
}

// --- Period Comparison ---

export async function getPeriodComparison(
  sql: SQL,
  days: number = 7,
  developerId?: string,
  developerIds?: string[]
): Promise<PeriodComparisonResult> {
  async function getMetrics(startDays: number, endDays: number) {
    if (developerId) {
      const [row] = await sql`
        SELECT
          COUNT(DISTINCT s.id)::INT as sessions,
          SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
          SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls,
          SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as failures,
          COUNT(DISTINCT s.developer_id)::INT as active_developers
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.created_at >= NOW() - make_interval(days => ${startDays})
          AND e.created_at < NOW() - make_interval(days => ${endDays})
          AND s.developer_id = ${developerId}`;
      return row;
    }
    if (developerIds !== undefined) {
      const [row] = await sql`
        SELECT
          COUNT(DISTINCT s.id)::INT as sessions,
          SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
          SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls,
          SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as failures,
          COUNT(DISTINCT s.developer_id)::INT as active_developers
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.created_at >= NOW() - make_interval(days => ${startDays})
          AND e.created_at < NOW() - make_interval(days => ${endDays})
          AND s.developer_id IN (${inList(developerIds)})`;
      return row;
    }
    const [row] = await sql`
      SELECT
        COUNT(DISTINCT s.id)::INT as sessions,
        SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
        SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls,
        SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as failures,
        COUNT(DISTINCT s.developer_id)::INT as active_developers
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.created_at >= NOW() - make_interval(days => ${startDays})
        AND e.created_at < NOW() - make_interval(days => ${endDays})`;
    return row;
  }

  const [current, previous] = await Promise.all([
    getMetrics(days, 0),
    getMetrics(days * 2, days),
  ]);

  const safeDiv = (a: number, b: number) => b === 0 ? 0 : Math.round(((a - b) / b) * 100);

  return {
    current: {
      sessions: current?.sessions ?? 0,
      prompts: current?.prompts ?? 0,
      tool_calls: current?.tool_calls ?? 0,
      failures: current?.failures ?? 0,
      active_developers: current?.active_developers ?? 0,
    },
    previous: {
      sessions: previous?.sessions ?? 0,
      prompts: previous?.prompts ?? 0,
      tool_calls: previous?.tool_calls ?? 0,
      failures: previous?.failures ?? 0,
      active_developers: previous?.active_developers ?? 0,
    },
    deltas: {
      sessions: safeDiv(current?.sessions ?? 0, previous?.sessions ?? 0),
      prompts: safeDiv(current?.prompts ?? 0, previous?.prompts ?? 0),
      tool_calls: safeDiv(current?.tool_calls ?? 0, previous?.tool_calls ?? 0),
      failures: safeDiv(current?.failures ?? 0, previous?.failures ?? 0),
      active_developers: safeDiv(current?.active_developers ?? 0, previous?.active_developers ?? 0),
    },
  };
}

// --- Tool Failure Analysis ---

export async function getToolFailureRates(
  sql: SQL,
  days: number = 30,
  developerId?: string,
  developerIds?: string[]
): Promise<ToolFailureRatePoint[]> {
  if (developerId) {
    return (await sql`
      SELECT
        e.created_at::DATE as day,
        e.payload->>'toolName' as tool_name,
        SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
        SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
        ROUND(
          (SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::NUMERIC /
          GREATEST(COUNT(*), 1)), 3
        )::FLOAT as failure_rate
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.event_type IN ('tool.complete', 'tool.fail')
        AND e.payload->>'toolName' IS NOT NULL
        AND e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id = ${developerId}
      GROUP BY day, tool_name
      Order BY day ASC, fail_count DESC`) as ToolFailureRatePoint[];
  }
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        e.created_at::DATE as day,
        e.payload->>'toolName' as tool_name,
        SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
        SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
        ROUND(
          (SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::NUMERIC /
          GREATEST(COUNT(*), 1)), 3
        )::FLOAT as failure_rate
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.event_type IN ('tool.complete', 'tool.fail')
        AND e.payload->>'toolName' IS NOT NULL
        AND e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})
      GROUP BY day, tool_name
      ORDER BY day ASC, fail_count DESC`) as ToolFailureRatePoint[];
  }
  return (await sql`
    SELECT
      e.created_at::DATE as day,
      e.payload->>'toolName' as tool_name,
      SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
      SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
      ROUND(
        (SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::NUMERIC /
        GREATEST(COUNT(*), 1)), 3
      )::FLOAT as failure_rate
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.event_type IN ('tool.complete', 'tool.fail')
      AND e.payload->>'toolName' IS NOT NULL
      AND e.created_at >= NOW() - make_interval(days => ${days})
    GROUP BY day, tool_name
    ORDER BY day ASC, fail_count DESC`) as ToolFailureRatePoint[];
}

export async function getFailureClusters(
  sql: SQL,
  days: number = 30,
  developerIds?: string[]
): Promise<FailureCluster[]> {
  let rows;
  if (developerIds !== undefined) {
    rows = await sql`
      SELECT
        e.payload->>'toolName' as tool_name,
        e.session_id,
        COUNT(*)::INT as fail_count,
        STRING_AGG(COALESCE(e.payload->>'errorMessage', ''), '|||') as error_messages_raw
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.event_type = 'tool.fail'
        AND e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})
      GROUP BY e.payload->>'toolName', e.session_id
      HAVING COUNT(*) >= 2
      ORDER BY fail_count DESC
      LIMIT 50`;
  } else {
    rows = await sql`
      SELECT
        e.payload->>'toolName' as tool_name,
        e.session_id,
        COUNT(*)::INT as fail_count,
        STRING_AGG(COALESCE(e.payload->>'errorMessage', ''), '|||') as error_messages_raw
      FROM events e
      WHERE e.event_type = 'tool.fail'
        AND e.created_at >= NOW() - make_interval(days => ${days})
      GROUP BY e.payload->>'toolName', e.session_id
      HAVING COUNT(*) >= 2
      ORDER BY fail_count DESC
      LIMIT 50`;
  }

  return (rows as any[]).map((r) => ({
    tool_name: r.tool_name,
    session_id: r.session_id,
    fail_count: r.fail_count,
    error_messages: (r.error_messages_raw || "")
      .split("|||")
      .filter((m: string) => m.length > 0)
      .slice(0, 5),
  }));
}

// --- Alert Rules CRUD ---

export async function getAlertRules(sql: SQL, orgId?: string): Promise<AlertRule[]> {
  if (orgId) {
    return (await sql`SELECT * FROM alert_rules WHERE organization_id = ${orgId} ORDER BY created_at DESC`) as AlertRule[];
  }
  return (await sql`SELECT * FROM alert_rules ORDER BY created_at DESC`) as AlertRule[];
}

export async function createAlertRule(
  sql: SQL,
  rule: Omit<AlertRule, "id" | "created_at">,
  orgId?: string
): Promise<AlertRule> {
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO alert_rules (id, rule_type, threshold, window_minutes, tool_name, enabled, organization_id)
    VALUES (${id}, ${rule.rule_type}, ${rule.threshold}, ${rule.window_minutes}, ${rule.tool_name}, ${rule.enabled}, ${orgId ?? null})`;
  const [created] = await sql`SELECT * FROM alert_rules WHERE id = ${id}`;
  return created as AlertRule;
}

export async function updateAlertRule(
  sql: SQL,
  id: string,
  updates: Partial<Omit<AlertRule, "id" | "created_at">>,
  orgId?: string
) {
  if (orgId) {
    if (updates.rule_type !== undefined) {
      await sql`UPDATE alert_rules SET rule_type = ${updates.rule_type} WHERE id = ${id} AND organization_id = ${orgId}`;
    }
    if (updates.threshold !== undefined) {
      await sql`UPDATE alert_rules SET threshold = ${updates.threshold} WHERE id = ${id} AND organization_id = ${orgId}`;
    }
    if (updates.window_minutes !== undefined) {
      await sql`UPDATE alert_rules SET window_minutes = ${updates.window_minutes} WHERE id = ${id} AND organization_id = ${orgId}`;
    }
    if (updates.tool_name !== undefined) {
      await sql`UPDATE alert_rules SET tool_name = ${updates.tool_name} WHERE id = ${id} AND organization_id = ${orgId}`;
    }
    if (updates.enabled !== undefined) {
      await sql`UPDATE alert_rules SET enabled = ${updates.enabled} WHERE id = ${id} AND organization_id = ${orgId}`;
    }
  } else {
    if (updates.rule_type !== undefined) {
      await sql`UPDATE alert_rules SET rule_type = ${updates.rule_type} WHERE id = ${id}`;
    }
    if (updates.threshold !== undefined) {
      await sql`UPDATE alert_rules SET threshold = ${updates.threshold} WHERE id = ${id}`;
    }
    if (updates.window_minutes !== undefined) {
      await sql`UPDATE alert_rules SET window_minutes = ${updates.window_minutes} WHERE id = ${id}`;
    }
    if (updates.tool_name !== undefined) {
      await sql`UPDATE alert_rules SET tool_name = ${updates.tool_name} WHERE id = ${id}`;
    }
    if (updates.enabled !== undefined) {
      await sql`UPDATE alert_rules SET enabled = ${updates.enabled} WHERE id = ${id}`;
    }
  }
}

export async function deleteAlertRule(sql: SQL, id: string, orgId?: string) {
  if (orgId) {
    await sql`DELETE FROM alert_rules WHERE id = ${id} AND organization_id = ${orgId}`;
  } else {
    await sql`DELETE FROM alert_rules WHERE id = ${id}`;
  }
}

export async function getRecentAlerts(sql: SQL, limit: number = 50, orgId?: string): Promise<AlertEvent[]> {
  if (orgId) {
    return (await sql`
      SELECT ae.*, d.name as developer_name
      FROM alert_events ae
      LEFT JOIN developers d ON ae.developer_id = d.id
      WHERE ae.organization_id = ${orgId}
      ORDER BY ae.triggered_at DESC
      LIMIT ${limit}`) as AlertEvent[];
  }
  return (await sql`
    SELECT ae.*, d.name as developer_name
    FROM alert_events ae
    LEFT JOIN developers d ON ae.developer_id = d.id
    ORDER BY ae.triggered_at DESC
    LIMIT ${limit}`) as AlertEvent[];
}

export async function acknowledgeAlert(sql: SQL, id: string, orgId?: string) {
  if (orgId) {
    await sql`UPDATE alert_events SET acknowledged = TRUE WHERE id = ${id} AND organization_id = ${orgId}`;
  } else {
    await sql`UPDATE alert_events SET acknowledged = TRUE WHERE id = ${id}`;
  }
}

export async function checkAlertThresholds(
  sql: SQL,
  sessionId: string,
  toolName: string
): Promise<AlertEvent | null> {
  const rules = await sql`SELECT * FROM alert_rules WHERE enabled = TRUE` as AlertRule[];

  for (const rule of rules) {
    if (rule.tool_name && rule.tool_name !== toolName) continue;

    let failCount: any;
    if (rule.tool_name) {
      [failCount] = await sql`
        SELECT COUNT(*)::INT as cnt FROM events
        WHERE session_id = ${sessionId}
          AND event_type = 'tool.fail'
          AND (payload->>'isInterrupt')::BOOLEAN IS NOT TRUE
          AND created_at >= NOW() - make_interval(mins => ${rule.window_minutes})
          AND payload->>'toolName' = ${rule.tool_name}`;
    } else {
      [failCount] = await sql`
        SELECT COUNT(*)::INT as cnt FROM events
        WHERE session_id = ${sessionId}
          AND event_type = 'tool.fail'
          AND (payload->>'isInterrupt')::BOOLEAN IS NOT TRUE
          AND created_at >= NOW() - make_interval(mins => ${rule.window_minutes})`;
    }

    if (failCount && failCount.cnt >= rule.threshold) {
      const [existing] = await sql`
        SELECT id FROM alert_events
        WHERE rule_id = ${rule.id} AND session_id = ${sessionId}
          AND triggered_at >= NOW() - make_interval(mins => ${rule.window_minutes})`;

      if (!existing) {
        const [session] = await sql`SELECT developer_id FROM sessions WHERE id = ${sessionId}`;
        const alertId = crypto.randomUUID();
        await sql`
          INSERT INTO alert_events (id, rule_id, session_id, developer_id, tool_name, failure_count, triggered_at, acknowledged)
          VALUES (${alertId}, ${rule.id}, ${sessionId}, ${(session as any)?.developer_id ?? ""}, ${toolName}, ${failCount.cnt}, NOW(), FALSE)`;
        const [alert] = await sql`
          SELECT ae.*, d.name as developer_name FROM alert_events ae
          LEFT JOIN developers d ON ae.developer_id = d.id
          WHERE ae.id = ${alertId}`;
        return alert as AlertEvent;
      }
    }
  }
  return null;
}

// --- Team Health ---

export async function getTeamHealth(sql: SQL, developerIds?: string[]): Promise<TeamHealthData> {
  // Velocity — aggregate week-over-week trends (no per-developer data)
  async function weekMetrics(startDays: number, endDays: number) {
    if (developerIds !== undefined) {
      const [row] = await sql`
        SELECT
          COUNT(DISTINCT s.id)::INT as sessions,
          SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
          SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls
        FROM events e
        JOIN sessions s ON e.session_id = s.id
        WHERE e.created_at >= NOW() - make_interval(days => ${startDays})
          AND e.created_at < NOW() - make_interval(days => ${endDays})
          AND s.developer_id IN (${inList(developerIds)})`;
      return row as any;
    }
    const [row] = await sql`
      SELECT
        COUNT(DISTINCT s.id)::INT as sessions,
        SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
        SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.created_at >= NOW() - make_interval(days => ${startDays})
        AND e.created_at < NOW() - make_interval(days => ${endDays})`;
    return row as any;
  }

  const cw = await weekMetrics(7, 0);
  const pw = await weekMetrics(14, 7);
  const safeDiv = (a: number, b: number) => b === 0 ? 0 : Math.round(((a - b) / b) * 100);

  const velocity = {
    current_week: { sessions: cw?.sessions ?? 0, prompts: cw?.prompts ?? 0, tool_calls: cw?.tool_calls ?? 0 },
    previous_week: { sessions: pw?.sessions ?? 0, prompts: pw?.prompts ?? 0, tool_calls: pw?.tool_calls ?? 0 },
    percent_change: {
      sessions: safeDiv(cw?.sessions ?? 0, pw?.sessions ?? 0),
      prompts: safeDiv(cw?.prompts ?? 0, pw?.prompts ?? 0),
      tool_calls: safeDiv(cw?.tool_calls ?? 0, pw?.tool_calls ?? 0),
    },
  };

  // Sessions needing attention — high tool failure rates indicate tooling issues.
  // No developer names — this surfaces problem sessions, not problem people.
  // Feeds org-wide reports, so only projects teammates may see are named.
  // No idle time tracking — thinking/reading/whiteboarding is not "stuck".
  let sessionsNeedingAttention;
  if (developerIds !== undefined) {
    sessionsNeedingAttention = await sql`
      SELECT
        s.id as session_id,
        CASE WHEN ${visibleSessionSql([])} THEN s.project_name END as project_name,
        ROUND(
          (SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::NUMERIC /
          GREATEST(SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail') THEN 1 ELSE 0 END), 1)), 2
        )::FLOAT as tool_failure_rate
      FROM sessions s
      LEFT JOIN events e ON e.session_id = s.id
      WHERE s.status = 'active'
        AND s.developer_id IN (${inList(developerIds)})
      GROUP BY s.id, s.project_name
      HAVING ROUND(
        (SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::NUMERIC /
        GREATEST(SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail') THEN 1 ELSE 0 END), 1)), 2
      ) > 0.3
      ORDER BY tool_failure_rate DESC` as SessionNeedingAttention[];
  } else {
    sessionsNeedingAttention = await sql`
      SELECT
        s.id as session_id,
        CASE WHEN ${visibleSessionSql([])} THEN s.project_name END as project_name,
        ROUND(
          (SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::NUMERIC /
          GREATEST(SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail') THEN 1 ELSE 0 END), 1)), 2
        )::FLOAT as tool_failure_rate
      FROM sessions s
      LEFT JOIN events e ON e.session_id = s.id
      WHERE s.status = 'active'
      GROUP BY s.id, s.project_name
      HAVING ROUND(
        (SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::NUMERIC /
        GREATEST(SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail') THEN 1 ELSE 0 END), 1)), 2
      ) > 0.3
      ORDER BY tool_failure_rate DESC` as SessionNeedingAttention[];
  }

  return { velocity, sessionsNeedingAttention };
}

// --- Project Board ---

export async function getProjectsOverview(
  sql: SQL,
  days: number = 30,
  developerIds?: string[],
  viewerDevIds: string[] = []
): Promise<ProjectDetail[]> {
  // Sessions the viewer may not see are pooled under a NULL project
  // ("Private projects") so they still count without naming the project.
  const visible = visibleSessionSql(viewerDevIds);
  // Aggregate session-level fields (status, duration, contributors) and
  // event-level fields (counts, failure rate, last activity) in separate CTEs
  // so the events JOIN does not multiply session rows. Without this, a project
  // with many events per session reports a wildly inflated total_minutes (see
  // DEV-25: perfectemp returned 8.37M minutes from ~140k events/session).
  if (developerIds !== undefined) {
    return (await sql`
      WITH session_agg AS (
        SELECT
          CASE WHEN ${visible} THEN s.project_name END AS project_name,
          CASE WHEN ${visible} THEN s.project_path END AS project_path,
          SUM(CASE WHEN s.status = 'active' THEN 1 ELSE 0 END)::INT AS active_sessions,
          COUNT(*)::INT AS total_sessions,
          SUM(
            CASE WHEN s.ended_at IS NOT NULL
              THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
              ELSE 0
            END
          ) AS total_minutes_raw,
          COUNT(DISTINCT s.developer_id)::INT AS contributor_count
        FROM sessions s
        WHERE s.started_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id IN (${inList(developerIds)})
        GROUP BY 1, 2
      ),
      event_agg AS (
        SELECT
          CASE WHEN ${visible} THEN s.project_name END AS project_name,
          CASE WHEN ${visible} THEN s.project_path END AS project_path,
          COUNT(e.id)::INT AS total_events,
          SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::NUMERIC AS fail_count,
          SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail') THEN 1 ELSE 0 END)::NUMERIC AS attempt_count,
          MAX(e.created_at) AS last_activity
        FROM sessions s
        LEFT JOIN events e ON e.session_id = s.id
        WHERE s.started_at >= NOW() - make_interval(days => ${days})
          AND s.developer_id IN (${inList(developerIds)})
        GROUP BY 1, 2
      )
      SELECT
        sa.project_name AS name,
        sa.project_path AS path,
        sa.active_sessions,
        sa.total_sessions,
        COALESCE(ea.total_events, 0)::INT AS total_events,
        ROUND(sa.total_minutes_raw::NUMERIC, 1)::FLOAT AS total_minutes,
        sa.contributor_count,
        ROUND(
          (COALESCE(ea.fail_count, 0) / GREATEST(COALESCE(ea.attempt_count, 0), 1)),
          3
        )::FLOAT AS failure_rate,
        ea.last_activity,
        ROUND(
          ((1 - COALESCE(ea.fail_count, 0) / GREATEST(COALESCE(ea.attempt_count, 0), 1)) * 100),
          0
        )::FLOAT AS health_score
      FROM session_agg sa
      LEFT JOIN event_agg ea
        ON ea.project_name IS NOT DISTINCT FROM sa.project_name
       AND ea.project_path IS NOT DISTINCT FROM sa.project_path
      ORDER BY total_events DESC`) as ProjectDetail[];
  }
  return (await sql`
    WITH session_agg AS (
      SELECT
        CASE WHEN ${visible} THEN s.project_name END AS project_name,
        CASE WHEN ${visible} THEN s.project_path END AS project_path,
        SUM(CASE WHEN s.status = 'active' THEN 1 ELSE 0 END)::INT AS active_sessions,
        COUNT(*)::INT AS total_sessions,
        SUM(
          CASE WHEN s.ended_at IS NOT NULL
            THEN EXTRACT(EPOCH FROM (s.ended_at - s.started_at)) / 60
            ELSE 0
          END
        ) AS total_minutes_raw,
        COUNT(DISTINCT s.developer_id)::INT AS contributor_count
      FROM sessions s
      WHERE s.started_at >= NOW() - make_interval(days => ${days})
      GROUP BY 1, 2
    ),
    event_agg AS (
      SELECT
        CASE WHEN ${visible} THEN s.project_name END AS project_name,
        CASE WHEN ${visible} THEN s.project_path END AS project_path,
        COUNT(e.id)::INT AS total_events,
        SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::NUMERIC AS fail_count,
        SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail') THEN 1 ELSE 0 END)::NUMERIC AS attempt_count,
        MAX(e.created_at) AS last_activity
      FROM sessions s
      LEFT JOIN events e ON e.session_id = s.id
      WHERE s.started_at >= NOW() - make_interval(days => ${days})
      GROUP BY 1, 2
    )
    SELECT
      sa.project_name AS name,
      sa.project_path AS path,
      sa.active_sessions,
      sa.total_sessions,
      COALESCE(ea.total_events, 0)::INT AS total_events,
      ROUND(sa.total_minutes_raw::NUMERIC, 1)::FLOAT AS total_minutes,
      sa.contributor_count,
      ROUND(
        (COALESCE(ea.fail_count, 0) / GREATEST(COALESCE(ea.attempt_count, 0), 1)),
        3
      )::FLOAT AS failure_rate,
      ea.last_activity,
      ROUND(
        ((1 - COALESCE(ea.fail_count, 0) / GREATEST(COALESCE(ea.attempt_count, 0), 1)) * 100),
        0
      )::FLOAT AS health_score
    FROM session_agg sa
    LEFT JOIN event_agg ea
      ON ea.project_name IS NOT DISTINCT FROM sa.project_name
     AND ea.project_path IS NOT DISTINCT FROM sa.project_path
    ORDER BY total_events DESC`) as ProjectDetail[];
}

export async function getProjectContributors(
  sql: SQL,
  projectName: string,
  days: number = 30,
  developerIds?: string[],
  viewerDevIds: string[] = []
): Promise<ProjectContributor[]> {
  // A named project only counts sessions the viewer may see.
  const visible = visibleSessionSql(viewerDevIds);
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        s.developer_id,
        d.name,
        COUNT(DISTINCT s.id)::INT as session_count,
        SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompt_count,
        MAX(e.created_at) as last_active
      FROM sessions s
      JOIN developers d ON s.developer_id = d.id
      LEFT JOIN events e ON e.session_id = s.id
      WHERE s.project_name = ${projectName}
        AND ${visible}
        AND s.started_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})
      GROUP BY s.developer_id, d.name
      ORDER BY prompt_count DESC`) as ProjectContributor[];
  }
  return (await sql`
    SELECT
      s.developer_id,
      d.name,
      COUNT(DISTINCT s.id)::INT as session_count,
      SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompt_count,
      MAX(e.created_at) as last_active
    FROM sessions s
    JOIN developers d ON s.developer_id = d.id
    LEFT JOIN events e ON e.session_id = s.id
    WHERE s.project_name = ${projectName}
        AND ${visible}
      AND s.started_at >= NOW() - make_interval(days => ${days})
    GROUP BY s.developer_id, d.name
    ORDER BY prompt_count DESC`) as ProjectContributor[];
}

export async function getProjectToolUsage(
  sql: SQL,
  projectName: string,
  days: number = 30,
  developerIds?: string[],
  viewerDevIds: string[] = []
): Promise<ToolUsageDataPoint[]> {
  // A named project only counts sessions the viewer may see.
  const visible = visibleSessionSql(viewerDevIds);
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        e.payload->>'toolName' as tool_name,
        SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
        SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
        COUNT(*)::INT as total
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE e.event_type IN ('tool.complete', 'tool.fail')
        AND e.payload->>'toolName' IS NOT NULL
        AND s.project_name = ${projectName}
        AND ${visible}
        AND e.created_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})
      GROUP BY tool_name
      ORDER BY total DESC
      LIMIT 15`) as ToolUsageDataPoint[];
  }
  return (await sql`
    SELECT
      e.payload->>'toolName' as tool_name,
      SUM(CASE WHEN e.event_type = 'tool.complete' THEN 1 ELSE 0 END)::INT as success_count,
      SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as fail_count,
      COUNT(*)::INT as total
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.event_type IN ('tool.complete', 'tool.fail')
      AND e.payload->>'toolName' IS NOT NULL
      AND s.project_name = ${projectName}
        AND ${visible}
      AND e.created_at >= NOW() - make_interval(days => ${days})
    GROUP BY tool_name
    ORDER BY total DESC
    LIMIT 15`) as ToolUsageDataPoint[];
}

export async function getProjectActivityOverTime(
  sql: SQL,
  projectName: string,
  days: number = 30,
  developerIds?: string[],
  viewerDevIds: string[] = []
): Promise<ActivityDataPoint[]> {
  // A named project only counts sessions the viewer may see.
  const visible = visibleSessionSql(viewerDevIds);
  if (developerIds !== undefined) {
    return (await sql`
      SELECT
        e.created_at::DATE as day,
        COUNT(*)::INT as total_events,
        COUNT(DISTINCT e.session_id)::INT as sessions,
        SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
        SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls
      FROM events e
      WHERE e.created_at >= NOW() - make_interval(days => ${days})
        AND e.session_id IN (
          SELECT s.id FROM sessions s
          WHERE s.project_name = ${projectName}
            AND ${visible}
            AND s.developer_id IN (${inList(developerIds)})
        )
      GROUP BY e.created_at::DATE
      ORDER BY day ASC`) as ActivityDataPoint[];
  }
  return (await sql`
    SELECT
      e.created_at::DATE as day,
      COUNT(*)::INT as total_events,
      COUNT(DISTINCT e.session_id)::INT as sessions,
      SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as prompts,
      SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::INT as tool_calls
    FROM events e
    WHERE e.created_at >= NOW() - make_interval(days => ${days})
      AND e.session_id IN (SELECT s.id FROM sessions s WHERE s.project_name = ${projectName} AND ${visible})
    GROUP BY e.created_at::DATE
    ORDER BY day ASC`) as ActivityDataPoint[];
}

// --- Digest / Export ---

export async function generateDigest(
  sql: SQL,
  periodStart: string,
  periodEnd: string,
  digestType: string,
  developerIds?: string[]
): Promise<DigestEntry> {
  const devFilter = developerIds !== undefined
    ? Sql.unsafe(`AND s.developer_id IN (${quoteIds(developerIds)})`)
    : Sql.unsafe("");

  const [metrics] = await sql`
    SELECT
      COUNT(DISTINCT s.id)::INT as total_sessions,
      SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::INT as total_prompts,
      SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.start') THEN 1 ELSE 0 END)::INT as total_tool_calls,
      SUM(CASE WHEN e.event_type = 'tool.fail' THEN 1 ELSE 0 END)::INT as total_failures,
      COUNT(DISTINCT s.developer_id)::INT as active_developers,
      COUNT(DISTINCT s.project_name)::INT as active_projects
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.created_at >= ${periodStart}::TIMESTAMPTZ AND e.created_at < ${periodEnd}::TIMESTAMPTZ
      ${devFilter}`;

  // Digests are read org-wide: hidden sessions pool under a NULL project.
  const topProjects = await sql`
    SELECT CASE WHEN ${visibleSessionSql([])} THEN s.project_name END as name, COUNT(e.id)::INT as events
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.created_at >= ${periodStart}::TIMESTAMPTZ AND e.created_at < ${periodEnd}::TIMESTAMPTZ
      ${devFilter}
    GROUP BY 1 ORDER BY events DESC LIMIT 5`;

  const notableFailures = await sql`
    SELECT e.payload->>'toolName' as tool_name, COUNT(*)::INT as count
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE e.event_type = 'tool.fail'
      AND e.created_at >= ${periodStart}::TIMESTAMPTZ AND e.created_at < ${periodEnd}::TIMESTAMPTZ
      ${devFilter}
    GROUP BY tool_name ORDER BY count DESC LIMIT 5`;

  // Compute period in days for ROI/project queries
  const periodDays = Math.max(
    1,
    Math.ceil((new Date(periodEnd).getTime() - new Date(periodStart).getTime()) / (1000 * 60 * 60 * 24))
  );

  const [roiEfficiency, projectActivity] = await Promise.all([
    getAiRoiEfficiency(sql, periodDays, developerIds),
    getProjectActivity(sql, undefined, periodDays, developerIds),
  ]);

  const totalProjectSessions = projectActivity.reduce((sum, p) => sum + p.session_count, 0);

  const summary: DigestSummary = {
    total_sessions: (metrics as any)?.total_sessions ?? 0,
    total_prompts: (metrics as any)?.total_prompts ?? 0,
    total_tool_calls: (metrics as any)?.total_tool_calls ?? 0,
    total_failures: (metrics as any)?.total_failures ?? 0,
    active_developers: (metrics as any)?.active_developers ?? 0,
    active_projects: (metrics as any)?.active_projects ?? 0,
    top_projects: (topProjects as any[]).map((p) => ({ name: p.name, events: p.events })),
    notable_failures: (notableFailures as any[]).map((f) => ({ tool_name: f.tool_name, count: f.count })),
    roi: {
      prompts_per_session: roiEfficiency.prompts_per_session,
      tool_calls_per_session: roiEfficiency.tool_calls_per_session,
      sessions_per_developer: roiEfficiency.sessions_per_developer,
    },
    project_allocation: projectActivity.slice(0, 5).map((p) => ({
      project_name: p.project_name,
      percentage: totalProjectSessions > 0 ? Math.round((p.session_count / totalProjectSessions) * 100) : 0,
    })),
  };

  const id = crypto.randomUUID();
  await sql`
    INSERT INTO digests (id, digest_type, period_start, period_end, summary, generated_at)
    VALUES (${id}, ${digestType}, ${periodStart}::TIMESTAMPTZ, ${periodEnd}::TIMESTAMPTZ, ${summary}::jsonb, NOW())
    ON CONFLICT (digest_type, period_start) DO UPDATE SET summary = ${summary}::jsonb, generated_at = NOW()`;

  const [digest] = await sql`SELECT * FROM digests WHERE digest_type = ${digestType} AND period_start = ${periodStart}::TIMESTAMPTZ`;
  return digest as any as DigestEntry;
}

export async function getDigests(sql: SQL, limit: number = 20, orgId?: string): Promise<DigestEntry[]> {
  let rows;
  if (orgId) {
    rows = await sql`
      SELECT * FROM digests WHERE organization_id = ${orgId} ORDER BY generated_at DESC LIMIT ${limit}`;
  } else {
    rows = await sql`
      SELECT * FROM digests ORDER BY generated_at DESC LIMIT ${limit}`;
  }

  return (rows as any[]).map((r) => ({
    ...r,
    summary: typeof r.summary === "string" ? JSON.parse(r.summary) : r.summary,
  }));
}

export async function getExportData(
  sql: SQL,
  dataType: string,
  days: number = 30,
  developerId?: string,
  developerIds?: string[]
): Promise<unknown[]> {
  switch (dataType) {
    case "team-activity":
      return [await getTeamActivitySummary(sql, days, developerIds)];
    case "sessions":
      return getAllSessions(sql, 500, developerIds);
    case "activity":
      return getDeveloperActivityOverTime(sql, developerId, days, developerIds);
    case "failures":
      return getToolFailureRates(sql, days, developerId, developerIds);
    case "tools":
      return getToolUsageBreakdown(sql, developerId, days, developerIds);
    default:
      return [];
  }
}

// --- AI ROI Efficiency ---

export async function getAiRoiEfficiency(
  sql: SQL,
  days: number = 30,
  developerIds?: string[]
): Promise<{
  prompts_per_session: number;
  tool_calls_per_session: number;
  sessions_per_developer: number;
  active_days_per_developer: number;
  total_sessions: number;
  total_developers: number;
}> {
  let row;
  if (developerIds !== undefined) {
    [row] = await sql`
      SELECT
        COUNT(DISTINCT s.id)::INT as total_sessions,
        COUNT(DISTINCT s.developer_id)::INT as total_developers,
        ROUND(
          (SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::FLOAT /
          GREATEST(COUNT(DISTINCT s.id), 1))::NUMERIC, 2
        )::FLOAT as prompts_per_session,
        ROUND(
          (SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::FLOAT /
          GREATEST(COUNT(DISTINCT s.id), 1))::NUMERIC, 2
        )::FLOAT as tool_calls_per_session,
        ROUND(
          (COUNT(DISTINCT s.id)::FLOAT /
          GREATEST(COUNT(DISTINCT s.developer_id), 1))::NUMERIC, 2
        )::FLOAT as sessions_per_developer,
        ROUND(
          (COUNT(DISTINCT s.started_at::DATE)::FLOAT /
          GREATEST(COUNT(DISTINCT s.developer_id), 1))::NUMERIC, 2
        )::FLOAT as active_days_per_developer
      FROM sessions s
      LEFT JOIN events e ON e.session_id = s.id
      WHERE s.started_at >= NOW() - make_interval(days => ${days})
        AND s.developer_id IN (${inList(developerIds)})`;
  } else {
    [row] = await sql`
      SELECT
        COUNT(DISTINCT s.id)::INT as total_sessions,
        COUNT(DISTINCT s.developer_id)::INT as total_developers,
        ROUND(
          (SUM(CASE WHEN e.event_type = 'prompt.submit' THEN 1 ELSE 0 END)::FLOAT /
          GREATEST(COUNT(DISTINCT s.id), 1))::NUMERIC, 2
        )::FLOAT as prompts_per_session,
        ROUND(
          (SUM(CASE WHEN e.event_type IN ('tool.complete', 'tool.fail', 'tool.start') THEN 1 ELSE 0 END)::FLOAT /
          GREATEST(COUNT(DISTINCT s.id), 1))::NUMERIC, 2
        )::FLOAT as tool_calls_per_session,
        ROUND(
          (COUNT(DISTINCT s.id)::FLOAT /
          GREATEST(COUNT(DISTINCT s.developer_id), 1))::NUMERIC, 2
        )::FLOAT as sessions_per_developer,
        ROUND(
          (COUNT(DISTINCT s.started_at::DATE)::FLOAT /
          GREATEST(COUNT(DISTINCT s.developer_id), 1))::NUMERIC, 2
        )::FLOAT as active_days_per_developer
      FROM sessions s
      LEFT JOIN events e ON e.session_id = s.id
      WHERE s.started_at >= NOW() - make_interval(days => ${days})`;
  }

  return {
    prompts_per_session: (row as any)?.prompts_per_session ?? 0,
    tool_calls_per_session: (row as any)?.tool_calls_per_session ?? 0,
    sessions_per_developer: (row as any)?.sessions_per_developer ?? 0,
    active_days_per_developer: (row as any)?.active_days_per_developer ?? 0,
    total_sessions: (row as any)?.total_sessions ?? 0,
    total_developers: (row as any)?.total_developers ?? 0,
  };
}

// --- Public Stats (no auth required) ---

export async function getPublicStats(sql: SQL) {
  const [row] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM developers) AS total_developers,
      (SELECT COUNT(*)::int FROM sessions) AS total_sessions,
      (SELECT COUNT(*)::int FROM events) AS total_events,
      (SELECT COUNT(*)::int FROM sessions WHERE status = 'active') AS active_sessions
  `;
  return {
    totalDevelopers: (row as any)?.total_developers ?? 0,
    totalSessions: (row as any)?.total_sessions ?? 0,
    totalEvents: (row as any)?.total_events ?? 0,
    activeSessions: (row as any)?.active_sessions ?? 0,
  };
}

// --- Session Titles ---

export async function getSessionsNeedingTitles(
  sql: SQL,
  intervalMinutes: number,
  developerIds?: string[]
) {
  if (developerIds !== undefined) {
    return await sql`
      SELECT DISTINCT s.id, s.developer_id, s.project_name, s.current_title, s.privacy_mode,
        (SELECT share_details FROM developers WHERE id = s.developer_id) AS owner_share_details
      FROM sessions s
      INNER JOIN events e ON e.session_id = s.id
      WHERE s.status = 'active'
        AND s.developer_id IN (${inList(developerIds)})
        AND e.event_type = 'prompt.submit'
        AND e.payload ? 'promptText'
        AND (
          s.current_title IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM session_titles st
            WHERE st.session_id = s.id
              AND st.generated_at > NOW() - make_interval(mins => ${intervalMinutes})
          )
        )`;
  }
  return await sql`
    SELECT DISTINCT s.id, s.developer_id, s.project_name, s.current_title, s.privacy_mode,
        (SELECT share_details FROM developers WHERE id = s.developer_id) AS owner_share_details
    FROM sessions s
    INNER JOIN events e ON e.session_id = s.id
    WHERE s.status = 'active'
      AND e.event_type = 'prompt.submit'
      AND e.payload ? 'promptText'
      AND (
        s.current_title IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM session_titles st
          WHERE st.session_id = s.id
            AND st.generated_at > NOW() - make_interval(mins => ${intervalMinutes})
        )
      )`;
}

export async function getSessionEventsForTitle(
  sql: SQL,
  sessionId: string,
  limit: number = 30
) {
  return await sql`
    SELECT id, event_type, payload, created_at
    FROM events
    WHERE session_id = ${sessionId}
    ORDER BY created_at DESC
    LIMIT ${limit}`;
}

export async function saveSessionTitle(
  sql: SQL,
  sessionId: string,
  title: string,
  inputTokens: number,
  outputTokens: number
) {
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO session_titles (id, session_id, title, input_tokens, output_tokens)
    VALUES (${id}, ${sessionId}, ${title}, ${inputTokens}, ${outputTokens})`;
  await sql`
    UPDATE sessions SET current_title = ${title} WHERE id = ${sessionId}`;
}

export async function getSessionTitleHistory(sql: SQL, sessionId: string) {
  return await sql`
    SELECT id, session_id, title, generated_at
    FROM session_titles
    WHERE session_id = ${sessionId}
    ORDER BY generated_at ASC`;
}

// =============================================
// Ethics Audit Log
// =============================================

export async function insertEthicsAuditBatch(
  sql: SQL,
  events: Array<{ organization_id: string | null; event_type: string; details: Record<string, unknown> }>
) {
  await sql.begin(async (tx) => {
    for (const evt of events) {
      await tx`
        INSERT INTO ethics_audit_log (id, organization_id, event_type, details)
        VALUES (${crypto.randomUUID()}, ${evt.organization_id}, ${evt.event_type}, ${evt.details}::jsonb)`;
    }
  });
}

export async function getEthicsAuditLog(
  sql: SQL,
  orgId: string,
  limit: number = 50,
  offset: number = 0,
  eventType?: string
): Promise<EthicsAuditEntry[]> {
  if (eventType) {
    return await sql`
      SELECT id, organization_id, event_type, details, created_at
      FROM ethics_audit_log
      WHERE organization_id = ${orgId} AND event_type = ${eventType}
      ORDER BY created_at DESC
      LIMIT ${limit} OFFSET ${offset}` as unknown as EthicsAuditEntry[];
  }
  return await sql`
    SELECT id, organization_id, event_type, details, created_at
    FROM ethics_audit_log
    WHERE organization_id = ${orgId}
    ORDER BY created_at DESC
    LIMIT ${limit} OFFSET ${offset}` as unknown as EthicsAuditEntry[];
}

export async function getEthicsAuditSummary(
  sql: SQL,
  orgId: string,
  days: number = 7
): Promise<EthicsAuditSummary[]> {
  return await sql`
    SELECT
      event_type,
      COUNT(*)::INT AS count,
      MAX(created_at) AS last_occurred
    FROM ethics_audit_log
    WHERE organization_id = ${orgId}
      AND created_at >= NOW() - make_interval(days => ${days})
    GROUP BY event_type
    ORDER BY count DESC` as unknown as EthicsAuditSummary[];
}

// =============================================
// Data Retention
// =============================================

export async function getRetentionSettings(sql: SQL, orgId: string) {
  const [row] = await sql`
    SELECT retention_days, anonymize_on_expire
    FROM organization_settings
    WHERE organization_id = ${orgId}`;
  return {
    retention_days: (row as any)?.retention_days ?? 90,
    anonymize_on_expire: (row as any)?.anonymize_on_expire ?? true,
  };
}

export async function anonymizeOldSessions(
  sql: SQL,
  developerIds: string[],
  cutoffDate: string
): Promise<number> {
  if (developerIds.length === 0) return 0;
  const result = await sql`
    UPDATE sessions
    SET developer_id = 'anonymized'
    WHERE developer_id IN (${inList(developerIds)})
      AND status = 'ended'
      AND ended_at IS NOT NULL
      AND ended_at < ${cutoffDate}::TIMESTAMPTZ
      AND developer_id != 'anonymized'`;
  return (result as any[]).length ?? 0;
}

export async function purgeOldEvents(
  sql: SQL,
  developerIds: string[],
  cutoffDate: string
): Promise<number> {
  if (developerIds.length === 0) return 0;
  const result = await sql`
    DELETE FROM events
    WHERE session_id IN (
      SELECT id FROM sessions
      WHERE developer_id IN (${inList(developerIds)})
        AND status = 'ended'
        AND ended_at IS NOT NULL
        AND ended_at < ${cutoffDate}::TIMESTAMPTZ
    )
    AND created_at < ${cutoffDate}::TIMESTAMPTZ`;
  return (result as any[]).length ?? 0;
}

export async function logRetentionPurge(
  sql: SQL,
  orgId: string,
  eventsDeleted: number,
  sessionsAnonymized: number
) {
  await sql`
    INSERT INTO retention_log (id, organization_id, events_deleted, sessions_anonymized)
    VALUES (${crypto.randomUUID()}, ${orgId}, ${eventsDeleted}, ${sessionsAnonymized})`;
}

// =============================================
// Consent / Privacy
// =============================================

export async function getConsentOverview(
  sql: SQL,
  orgId: string,
  developerIds: string[]
): Promise<ConsentOverview> {
  if (developerIds.length === 0) {
    return {
      total_developers: 0,
      sharing_details: 0,
      privacy_mode_count: 0,
      data_categories: getStaticDataCategories(),
    };
  }

  const [counts] = await sql`
    SELECT
      COUNT(*)::INT AS total,
      COUNT(*) FILTER (WHERE d.share_details = TRUE)::INT AS sharing
    FROM developers d
    JOIN organization_developer od ON od.developer_id = d.id AND od.organization_id = ${orgId}
    WHERE d.id IN (${inList(developerIds)})`;

  const [privacyCounts] = await sql`
    SELECT COUNT(DISTINCT s.id)::INT AS cnt
    FROM sessions s
    JOIN organization_developer od ON od.developer_id = s.developer_id AND od.organization_id = ${orgId}
    WHERE s.developer_id IN (${inList(developerIds)})
      AND s.privacy_mode = 'private'
      AND s.started_at >= NOW() - '30 days'::INTERVAL`;

  return {
    total_developers: (counts as any)?.total ?? 0,
    sharing_details: (counts as any)?.sharing ?? 0,
    privacy_mode_count: (privacyCounts as any)?.cnt ?? 0,
    data_categories: getStaticDataCategories(),
  };
}

function getStaticDataCategories() {
  return [
    { name: "Session Metadata", description: "Session start/end times, project name, permission mode", collected: true, opt_in_required: false },
    { name: "Event Types & Timestamps", description: "Event type (tool.complete, prompt.submit, etc.) and when it occurred", collected: true, opt_in_required: false },
    { name: "Tool Names & Results", description: "Which tools were used, success/fail status, duration", collected: true, opt_in_required: false },
    { name: "Prompt Length", description: "Character count of prompts (not the prompt text itself)", collected: true, opt_in_required: false },
    { name: "Developer Identity", description: "SHA256 hash of git email, display name", collected: true, opt_in_required: false },
    { name: "Prompt Text", description: "Actual prompt content sent to Claude", collected: true, opt_in_required: true },
    { name: "Tool Input", description: "Parameters passed to tools (file paths, code snippets)", collected: true, opt_in_required: true },
    { name: "Response Text", description: "Claude's response content", collected: true, opt_in_required: true },
  ];
}

/** Org developers who opted in to sharing their sessions with the team. */
export async function getSharingDeveloperIds(sql: SQL, developerIds: string[]): Promise<string[]> {
  if (developerIds.length === 0) return [];
  const rows = await sql`
    SELECT id FROM developers
    WHERE id IN (${inList(developerIds)}) AND share_details = TRUE` as { id: string }[];
  return rows.map((r) => r.id);
}

/** Who owns a session's live updates: the owner's consent, privacy mode and linked dashboard users. */
export async function getSessionAudience(sql: SQL, developerId: string, sessionId: string) {
  const [row] = await sql`
    SELECT d.share_details,
      (SELECT privacy_mode FROM sessions WHERE id = ${sessionId}) AS privacy_mode,
      COALESCE(
        (SELECT array_agg(DISTINCT owner) FROM (
          SELECT auth_user_id AS owner FROM user_developer_link WHERE developer_id = d.id
          -- A bot's owner gets its live updates in full (migration 059).
          UNION SELECT owner_user_id FROM bot_api_keys WHERE developer_id = d.id
        ) owners),
        '{}'
      ) AS owner_user_ids
    FROM developers d
    WHERE d.id = ${developerId}` as any[];
  return {
    shareDetails: row?.share_details === true,
    privacyMode: (row?.privacy_mode ?? null) as string | null,
    ownerUserIds: (row?.owner_user_ids ?? []) as string[],
  };
}

/** The fields services/visibility.ts needs to resolve visibility for sessions. */
export async function getSessionVisibilityRows(sql: SQL, sessionIds: string[]) {
  if (sessionIds.length === 0) return [];
  return await sql`
    SELECT s.id, s.developer_id, s.privacy_mode, d.share_details AS owner_share_details
    FROM sessions s JOIN developers d ON d.id = s.developer_id
    WHERE s.id IN (${inList(sessionIds)})`;
}

/**
 * Set "Share my sessions with my team" for every developer identity a user
 * has linked. Turning it on records consent under the current wording
 * (see migration 049).
 */
export async function updateDeveloperPrivacy(
  sql: SQL,
  developerIds: string[],
  shareDetails: boolean
) {
  if (developerIds.length === 0) return;
  await sql`
    UPDATE developers SET
      share_details = ${shareDetails},
      share_details_updated_at = NOW(),
      team_sharing_consented_at = CASE WHEN ${shareDetails} THEN NOW() ELSE team_sharing_consented_at END
    WHERE id IN (${inList(developerIds)})`;
}

/** True only when every one of these developer identities shares with the team. */
export async function getDevelopersSharing(sql: SQL, developerIds: string[]): Promise<boolean> {
  if (developerIds.length === 0) return false;
  const [row] = await sql`
    SELECT BOOL_AND(share_details) AS sharing FROM developers
    WHERE id IN (${inList(developerIds)})` as any[];
  return row?.sharing === true;
}

export async function createDataRequest(
  sql: SQL,
  developerId: string,
  orgId: string,
  requestType: "export" | "deletion"
): Promise<DataRequest> {
  const id = crypto.randomUUID();
  await sql`
    INSERT INTO data_requests (id, developer_id, organization_id, request_type)
    VALUES (${id}, ${developerId}, ${orgId}, ${requestType})`;
  return {
    id,
    developer_id: developerId,
    organization_id: orgId,
    request_type: requestType,
    status: "pending",
    requested_at: new Date().toISOString(),
    completed_at: null,
    handled_by: null,
    notes: null,
  };
}

export async function getDataRequests(
  sql: SQL,
  orgId: string,
  developerId?: string,
  limit: number = 50
): Promise<DataRequest[]> {
  if (developerId) {
    return await sql`
      SELECT dr.*, d.name AS developer_name
      FROM data_requests dr
      LEFT JOIN developers d ON dr.developer_id = d.id
      WHERE dr.organization_id = ${orgId} AND dr.developer_id = ${developerId}
      ORDER BY dr.requested_at DESC
      LIMIT ${limit}` as unknown as DataRequest[];
  }
  return await sql`
    SELECT dr.*, d.name AS developer_name
    FROM data_requests dr
    LEFT JOIN developers d ON dr.developer_id = d.id
    WHERE dr.organization_id = ${orgId}
    ORDER BY dr.requested_at DESC
    LIMIT ${limit}` as unknown as DataRequest[];
}

export async function updateDataRequestStatus(
  sql: SQL,
  requestId: string,
  orgId: string,
  status: "processing" | "completed" | "rejected",
  handledBy: string,
  notes?: string
) {
  const completedAt = status === "completed" || status === "rejected" ? new Date().toISOString() : null;
  await sql`
    UPDATE data_requests
    SET status = ${status}, handled_by = ${handledBy}, notes = ${notes ?? null},
        completed_at = ${completedAt}::TIMESTAMPTZ
    WHERE id = ${requestId} AND organization_id = ${orgId}`;
}

// =============================================
// Tooling Health
// =============================================

export async function getToolingHealthSummary(
  sql: SQL,
  developerIds: string[],
  days: number = 7,
  viewerDevIds: string[] = []
): Promise<ToolingHealthSummary[]> {
  if (developerIds.length === 0) return [];

  // Projects of sessions the viewer may not see pool under NULL.
  return await sql`
    WITH recent AS (
      SELECT
        e.payload->>'toolName' AS tool_name,
        CASE WHEN ${visibleSessionSql(viewerDevIds)} THEN s.project_name END AS project_name,
        COUNT(*)::INT AS total_calls,
        COUNT(*) FILTER (WHERE e.event_type = 'tool.fail')::INT AS failure_count,
        ROUND(
          COUNT(*) FILTER (WHERE e.event_type = 'tool.fail')::NUMERIC * 100
          / NULLIF(COUNT(*), 0), 2
        ) AS failure_rate,
        AVG((e.payload->>'duration')::NUMERIC)::INT AS avg_duration_ms
      FROM events e
      JOIN sessions s ON e.session_id = s.id
      WHERE s.developer_id IN (${inList(developerIds)})
        AND e.event_type IN ('tool.complete', 'tool.fail')
        AND e.created_at >= NOW() - make_interval(days => ${days})
      GROUP BY 1, 2
      HAVING COUNT(*) >= 3
    )
    SELECT *, 'stable'::TEXT AS trend FROM recent
    ORDER BY failure_rate DESC, total_calls DESC` as unknown as ToolingHealthSummary[];
}

export async function getToolingHealthTrends(
  sql: SQL,
  orgId: string,
  developerIds: string[],
  days: number = 14
): Promise<ToolingHealthTrend[]> {
  if (developerIds.length === 0) return [];

  return await sql`
    SELECT
      snapshot_date::TEXT AS date,
      tool_name,
      failure_rate::NUMERIC AS failure_rate,
      total_calls
    FROM tooling_health_snapshots
    WHERE organization_id = ${orgId}
      AND snapshot_date >= CURRENT_DATE - ${days}::INT
    ORDER BY snapshot_date ASC, tool_name` as unknown as ToolingHealthTrend[];
}

export async function snapshotToolingHealth(
  sql: SQL,
  orgId: string,
  developerIds: string[]
) {
  if (developerIds.length === 0) return;

  // Compute today's aggregates per tool+project. Snapshots are read org-wide,
  // so only projects teammates may see are named (services/visibility.ts).
  const rows = await sql`
    SELECT
      e.payload->>'toolName' AS tool_name,
      CASE WHEN ${visibleSessionSql([])} THEN s.project_name END AS project_name,
      COUNT(*)::INT AS total_calls,
      COUNT(*) FILTER (WHERE e.event_type = 'tool.fail')::INT AS failure_count,
      ROUND(
        COUNT(*) FILTER (WHERE e.event_type = 'tool.fail')::NUMERIC * 100
        / NULLIF(COUNT(*), 0), 2
      ) AS failure_rate,
      AVG((e.payload->>'duration')::NUMERIC)::INT AS avg_duration_ms
    FROM events e
    JOIN sessions s ON e.session_id = s.id
    WHERE s.developer_id IN (${inList(developerIds)})
      AND e.event_type IN ('tool.complete', 'tool.fail')
      AND e.created_at >= CURRENT_DATE
    GROUP BY 1, 2
    HAVING COUNT(*) >= 1`;

  for (const row of rows as any[]) {
    await sql`
      INSERT INTO tooling_health_snapshots
        (id, organization_id, tool_name, project_name, snapshot_date, total_calls, failure_count, failure_rate, avg_duration_ms)
      VALUES (
        ${crypto.randomUUID()}, ${orgId}, ${row.tool_name}, ${row.project_name},
        CURRENT_DATE, ${row.total_calls}, ${row.failure_count}, ${row.failure_rate}, ${row.avg_duration_ms}
      )
      ON CONFLICT (organization_id, snapshot_date, tool_name, COALESCE(project_name, '__all__'))
      DO UPDATE SET
        total_calls = EXCLUDED.total_calls,
        failure_count = EXCLUDED.failure_count,
        failure_rate = EXCLUDED.failure_rate,
        avg_duration_ms = EXCLUDED.avg_duration_ms`;
  }
}

// --- Session Feedback Data ---

export interface SessionFeedbackData {
  session: {
    id: string;
    project_name: string | null;
    project_path: string | null;
    started_at: string;
    ended_at: string | null;
    status: string;
    privacy_mode: string | null;
    duration_minutes: number | null;
  };
  eventStats: {
    total_events: number;
    prompt_count: number;
    tool_call_count: number;
    tool_fail_count: number;
    failure_rate_pct: number;
    unique_tools: string[];
  };
  errorSamples: Array<{ tool_name: string; error_message: string }>;
  promptSamples?: Array<{ prompt_text: string; prompt_length: number }>;
  toolInputSamples?: Array<{ tool_name: string; tool_input: string }>;
  toolResultSamples?: Array<{ tool_name: string; tool_result: string }>;
  responseSamples?: Array<{ response_text: string; response_length: number }>;
}

export async function getSessionFeedbackData(
  sql: SQL,
  sessionId: string,
  includeContent: boolean
): Promise<SessionFeedbackData | null> {
  const sessionRows = await sql`
    SELECT id, project_name, project_path, started_at, ended_at, status, privacy_mode,
      EXTRACT(EPOCH FROM (COALESCE(ended_at, NOW()) - started_at)) / 60 AS duration_minutes
    FROM sessions
    WHERE id = ${sessionId}
  ` as any[];

  if (sessionRows.length === 0) return null;
  const session = sessionRows[0];

  const events = await sql`
    SELECT event_type, payload, created_at
    FROM events
    WHERE session_id = ${sessionId}
    ORDER BY created_at
  ` as any[];

  let promptCount = 0;
  let toolCallCount = 0;
  let toolFailCount = 0;
  const toolSet = new Set<string>();
  const errorSamples: Array<{ tool_name: string; error_message: string }> = [];
  const promptSamples: Array<{ prompt_text: string; prompt_length: number }> = [];
  const toolInputSamples: Array<{ tool_name: string; tool_input: string }> = [];
  const toolResultSamples: Array<{ tool_name: string; tool_result: string }> = [];
  const responseSamples: Array<{ response_text: string; response_length: number }> = [];

  for (const event of events) {
    const payload = typeof event.payload === "string" ? JSON.parse(event.payload) : (event.payload ?? {});

    if (event.event_type === "prompt.submit") {
      promptCount++;
      if (includeContent && payload.promptText && promptSamples.length < 20) {
        promptSamples.push({
          prompt_text: String(payload.promptText).slice(0, 500),
          prompt_length: payload.promptLength ?? String(payload.promptText).length,
        });
      }
    } else if (event.event_type === "tool.complete" || event.event_type === "tool.start") {
      toolCallCount++;
      if (payload.toolName) toolSet.add(payload.toolName);
      if (includeContent && payload.toolInput && event.event_type === "tool.complete" && toolInputSamples.length < 20) {
        toolInputSamples.push({
          tool_name: payload.toolName ?? "unknown",
          tool_input: String(payload.toolInput).slice(0, 500),
        });
      }
      if (includeContent && payload.toolResult && event.event_type === "tool.complete" && toolResultSamples.length < 20) {
        toolResultSamples.push({
          tool_name: payload.toolName ?? "unknown",
          tool_result: String(payload.toolResult).slice(0, 5000),
        });
      }
    } else if (event.event_type === "tool.fail") {
      toolFailCount++;
      if (payload.toolName) toolSet.add(payload.toolName);
      if (errorSamples.length < 30) {
        errorSamples.push({
          tool_name: payload.toolName ?? "unknown",
          error_message: String(payload.errorMessage ?? "").slice(0, 300),
        });
      }
    } else if (event.event_type === "response.complete") {
      if (includeContent && payload.responseText && responseSamples.length < 10) {
        responseSamples.push({
          response_text: String(payload.responseText).slice(0, 500),
          response_length: payload.responseLength ?? String(payload.responseText).length,
        });
      }
    }
  }

  const totalTools = toolCallCount + toolFailCount;
  const failureRatePct = totalTools > 0 ? Math.round((toolFailCount / totalTools) * 100) : 0;

  const result: SessionFeedbackData = {
    session: {
      id: session.id,
      project_name: session.project_name ?? null,
      project_path: session.project_path ?? null,
      started_at: session.started_at,
      ended_at: session.ended_at ?? null,
      status: session.status,
      privacy_mode: session.privacy_mode ?? null,
      duration_minutes: session.duration_minutes != null ? Math.round(Number(session.duration_minutes)) : null,
    },
    eventStats: {
      total_events: events.length,
      prompt_count: promptCount,
      tool_call_count: toolCallCount,
      tool_fail_count: toolFailCount,
      failure_rate_pct: failureRatePct,
      unique_tools: Array.from(toolSet),
    },
    errorSamples,
  };

  if (includeContent) {
    if (promptSamples.length > 0) result.promptSamples = promptSamples;
    if (toolInputSamples.length > 0) result.toolInputSamples = toolInputSamples;
    if (toolResultSamples.length > 0) result.toolResultSamples = toolResultSamples;
    if (responseSamples.length > 0) result.responseSamples = responseSamples;
  }

  return result;
}

export async function detectToolingAnomalies(
  sql: SQL,
  orgId: string,
  developerIds: string[]
): Promise<Array<{ tool_name: string; project_name: string | null; current_rate: number; baseline_rate: number; total_calls: number }>> {
  if (developerIds.length === 0) return [];

  return await sql`
    WITH today AS (
      SELECT tool_name, project_name, failure_rate, total_calls
      FROM tooling_health_snapshots
      WHERE organization_id = ${orgId} AND snapshot_date = CURRENT_DATE
    ),
    baseline AS (
      SELECT tool_name, project_name,
        AVG(failure_rate) AS avg_rate
      FROM tooling_health_snapshots
      WHERE organization_id = ${orgId}
        AND snapshot_date >= CURRENT_DATE - 7
        AND snapshot_date < CURRENT_DATE
      GROUP BY tool_name, project_name
    )
    SELECT
      t.tool_name,
      -- Broadcast org-wide: name the project only if a teammate-visible session has it.
      CASE WHEN EXISTS (
        SELECT 1 FROM sessions vs
        WHERE vs.project_name = t.project_name
          AND vs.developer_id IN (${inList(developerIds)})
          AND ${visibleSessionSql([], "vs")}
      ) THEN t.project_name END AS project_name,
      t.failure_rate::NUMERIC AS current_rate,
      COALESCE(b.avg_rate, 0)::NUMERIC AS baseline_rate,
      t.total_calls
    FROM today t
    LEFT JOIN baseline b ON t.tool_name = b.tool_name
      AND (t.project_name = b.project_name OR (t.project_name IS NULL AND b.project_name IS NULL))
    WHERE t.total_calls >= 5
      AND t.failure_rate > COALESCE(b.avg_rate, 0) * 2
      AND t.failure_rate >= 10` as unknown as any[];
}

// --- Token Usage ---

export interface TokenUsageInput {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

/**
 * LEGACY (plugins before 0.23.0): update session token usage from the
 * tokenUsage on a response.complete or session.end event.
 *
 * That tokenUsage is the usage of the transcript's LAST API call, not a
 * running total, so keeping its per-segment peak stores roughly one call per
 * session: a ~40x undercount. Kept only so old plugins still produce a number;
 * sessions written here are marked token_source = 'legacy' and the token
 * estimator (db/tokenUsageQueries.ts) replaces them once they end. Sessions
 * with v2 figures (exact or estimated) are never touched.
 *
 * Cost is computed from the `token_pricing` table by matching `sessions.model`
 * against `token_pricing.model_pattern` via SQL LIKE. The most-specific match
 * wins (longest non-'*' pattern); the literal '*' row is the fallback when
 * the session has no model or no specific pattern matches. See migration
 * `038_token_pricing_model_patterns.sql` for seeded rows and
 * `packages/backend/docs/token-pricing.md` for the runbook on rate updates.
 */
export async function updateSessionTokens(
  sql: SQL,
  sessionId: string,
  usage: TokenUsageInput
) {
  await sql`
    UPDATE sessions SET
      total_input_tokens = (total_input_tokens - segment_peak_input) + GREATEST(segment_peak_input, ${usage.inputTokens}),
      total_output_tokens = (total_output_tokens - segment_peak_output) + GREATEST(segment_peak_output, ${usage.outputTokens}),
      total_cache_creation_tokens = (total_cache_creation_tokens - segment_peak_cache_creation) + GREATEST(segment_peak_cache_creation, ${usage.cacheCreationTokens}),
      total_cache_read_tokens = (total_cache_read_tokens - segment_peak_cache_read) + GREATEST(segment_peak_cache_read, ${usage.cacheReadTokens}),
      segment_peak_input = GREATEST(segment_peak_input, ${usage.inputTokens}),
      segment_peak_output = GREATEST(segment_peak_output, ${usage.outputTokens}),
      segment_peak_cache_creation = GREATEST(segment_peak_cache_creation, ${usage.cacheCreationTokens}),
      segment_peak_cache_read = GREATEST(segment_peak_cache_read, ${usage.cacheReadTokens}),
      token_source = 'legacy',
      estimated_cost_usd = (
        SELECT
          ((s.total_input_tokens - s.segment_peak_input) + GREATEST(s.segment_peak_input, ${usage.inputTokens})) * p.input_price_per_mtok / 1000000.0 +
          ((s.total_output_tokens - s.segment_peak_output) + GREATEST(s.segment_peak_output, ${usage.outputTokens})) * p.output_price_per_mtok / 1000000.0 +
          ((s.total_cache_creation_tokens - s.segment_peak_cache_creation) + GREATEST(s.segment_peak_cache_creation, ${usage.cacheCreationTokens})) * p.cache_creation_price_per_mtok / 1000000.0 +
          ((s.total_cache_read_tokens - s.segment_peak_cache_read) + GREATEST(s.segment_peak_cache_read, ${usage.cacheReadTokens})) * p.cache_read_price_per_mtok / 1000000.0
        FROM sessions s
        CROSS JOIN LATERAL (
          SELECT *
          FROM token_pricing
          WHERE (model_pattern <> '*' AND COALESCE(s.model, '') LIKE model_pattern)
             OR model_pattern = '*'
          ORDER BY (model_pattern = '*') ASC, length(model_pattern) DESC
          LIMIT 1
        ) p
        WHERE s.id = ${sessionId}
      )
    WHERE id = ${sessionId}
      AND (token_source IS NULL OR token_source = 'legacy')`;
  // An estimated session that an old plugin reactivated: hand it back to the
  // estimator, which re-reads all its events once it ends again.
  await sql`UPDATE sessions SET token_source = 'legacy' WHERE id = ${sessionId} AND token_source = 'estimated'`;
}

/**
 * Finalize the current compaction segment: reset peaks so the next segment starts fresh.
 * Called on compact.complete. Totals already reflect the segment via updateSessionTokens.
 */
export async function finalizeTokenSegment(sql: SQL, sessionId: string) {
  await sql`
    UPDATE sessions SET
      segment_peak_input = 0,
      segment_peak_output = 0,
      segment_peak_cache_creation = 0,
      segment_peak_cache_read = 0
    WHERE id = ${sessionId}`;
}

export async function getSessionTokenUsageSummary(
  sql: SQL,
  days: number,
  developerIds: string[]
): Promise<TokenUsageSummary> {
  const devList = inList(developerIds);
  const rows = await sql`
    SELECT
      COALESCE(SUM(total_input_tokens), 0)::BIGINT AS total_input_tokens,
      COALESCE(SUM(total_output_tokens), 0)::BIGINT AS total_output_tokens,
      COALESCE(SUM(total_cache_creation_tokens), 0)::BIGINT AS total_cache_creation_tokens,
      COALESCE(SUM(total_cache_read_tokens), 0)::BIGINT AS total_cache_read_tokens,
      COALESCE(SUM(estimated_cost_usd), 0)::NUMERIC AS total_estimated_cost_usd,
      COUNT(*) FILTER (WHERE total_input_tokens > 0 OR total_output_tokens > 0) AS sessions_with_token_data,
      COUNT(*) FILTER (WHERE token_source = 'estimated') AS sessions_estimated,
      COUNT(*) FILTER (WHERE token_source = 'legacy') AS sessions_legacy,
      COALESCE(AVG(
        CASE WHEN ended_at IS NOT NULL AND EXTRACT(EPOCH FROM (ended_at - started_at)) > 60
             AND (total_input_tokens + total_output_tokens) > 0
        THEN (total_input_tokens + total_output_tokens)::NUMERIC / (EXTRACT(EPOCH FROM (ended_at - started_at)) / 60.0)
        END
      ), 0)::NUMERIC AS avg_burn_rate,
      COALESCE(MAX(
        CASE WHEN ended_at IS NOT NULL AND EXTRACT(EPOCH FROM (ended_at - started_at)) > 60
             AND (total_input_tokens + total_output_tokens) > 0
        THEN (total_input_tokens + total_output_tokens)::NUMERIC / (EXTRACT(EPOCH FROM (ended_at - started_at)) / 60.0)
        END
      ), 0)::NUMERIC AS max_burn_rate,
      COUNT(*) FILTER (WHERE compaction_count > 0) AS sessions_compacted,
      COALESCE(SUM(compaction_count), 0)::INT AS total_compactions,
      COALESCE(AVG(CASE WHEN peak_context_tokens > 0 THEN peak_context_tokens END), 0)::BIGINT AS avg_peak_context_tokens,
      COALESCE(MAX(peak_context_tokens), 0)::BIGINT AS max_peak_context_tokens
    FROM sessions
    WHERE developer_id IN (${devList})
      AND started_at >= NOW() - make_interval(days => ${days})` as unknown as any[];

  const row = rows[0] ?? {};
  const totalInput = Number(row.total_input_tokens ?? 0);
  const totalCacheCreation = Number(row.total_cache_creation_tokens ?? 0);
  const totalCacheRead = Number(row.total_cache_read_tokens ?? 0);
  const sessionsWithData = Number(row.sessions_with_token_data ?? 0);
  const totalCost = Number(row.total_estimated_cost_usd ?? 0);
  const totalTokensForCache = totalInput + totalCacheCreation + totalCacheRead;

  return {
    total_input_tokens: totalInput,
    total_output_tokens: Number(row.total_output_tokens ?? 0),
    total_cache_creation_tokens: totalCacheCreation,
    total_cache_read_tokens: totalCacheRead,
    total_estimated_cost_usd: totalCost,
    avg_cost_per_session_usd: sessionsWithData > 0 ? totalCost / sessionsWithData : 0,
    cache_hit_rate: totalTokensForCache > 0 ? (totalCacheRead / totalTokensForCache) * 100 : 0,
    sessions_with_token_data: sessionsWithData,
    sessions_estimated: Number(row.sessions_estimated ?? 0),
    sessions_legacy: Number(row.sessions_legacy ?? 0),
    avg_burn_rate: Math.round(Number(row.avg_burn_rate ?? 0)),
    max_burn_rate: Math.round(Number(row.max_burn_rate ?? 0)),
    sessions_compacted: Number(row.sessions_compacted ?? 0),
    total_compactions: Number(row.total_compactions ?? 0),
    avg_peak_context_tokens: Number(row.avg_peak_context_tokens ?? 0),
    max_peak_context_tokens: Number(row.max_peak_context_tokens ?? 0),
  };
}

export async function getSessionTokenUsageOverTime(
  sql: SQL,
  days: number,
  developerIds: string[]
): Promise<TokenUsageOverTime[]> {
  const devList = inList(developerIds);
  return await sql`
    SELECT
      TO_CHAR(started_at::date, 'YYYY-MM-DD') AS day,
      COALESCE(SUM(total_input_tokens), 0)::BIGINT AS input_tokens,
      COALESCE(SUM(total_output_tokens), 0)::BIGINT AS output_tokens,
      COALESCE(SUM(total_cache_creation_tokens), 0)::BIGINT AS cache_creation_tokens,
      COALESCE(SUM(total_cache_read_tokens), 0)::BIGINT AS cache_read_tokens,
      COALESCE(SUM(estimated_cost_usd), 0)::NUMERIC AS estimated_cost_usd,
      COUNT(*) AS session_count
    FROM sessions
    WHERE developer_id IN (${devList})
      AND started_at >= NOW() - make_interval(days => ${days})
      AND (total_input_tokens > 0 OR total_output_tokens > 0)
    GROUP BY started_at::date
    ORDER BY day` as unknown as TokenUsageOverTime[];
}
