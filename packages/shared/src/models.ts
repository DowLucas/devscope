export type PrivacyMode = "private" | "open" | "standard" | null;

/**
 * human: a person (plugin with a personal API key). bot: automation (agents,
 * CI, scheduled `claude -p` runs) sending with a bot API key. Decided by the
 * server from the key, never by the plugin (migration 059).
 */
export type DeveloperKind = "human" | "bot";

export interface Developer {
  id: string;
  name: string;
  email: string;
  firstSeen: string;
  lastSeen: string;
  /** Missing from older servers: treat as "human". */
  kind?: DeveloperKind;
}

/** A bot of the active org, as GET /api/bots returns it. */
export interface BotSummary {
  id: string;
  name: string;
  kind: "bot";
  ownerName: string | null;
  /** The caller owns this bot (made its key). */
  mine: boolean;
  shareDetails: boolean;
  firstSeen: string;
  lastSeen: string;
  activeSessions: number;
  sessions: number;
  prompts: number;
  toolCalls: number;
  toolFailures: number;
  /** Bot keys that still verify. 0 = every key revoked. */
  liveKeys: number;
  /** Owner only, or when the bot shares its sessions; null otherwise. */
  tokens: number | null;
  costUsd: number | null;
}

export interface BotsOverview {
  days: number;
  bots: BotSummary[];
  totals: { bots: number; activeSessions: number; sessions: number; toolCalls: number; toolFailures: number };
  daily: { day: string; sessions: number; toolCalls: number; toolFailures: number }[];
}

/** A bot API key of the caller, as GET /api/bot-keys returns it. */
export interface BotKeyInfo {
  keyId: string;
  botName: string;
  developerId: string;
  start: string | null;
  expiresAt: string | null;
  enabled: boolean;
  createdAt: string;
}

/**
 * What the viewer may see of a session: their own (self), a teammate's who
 * opted in to sharing (shared), or only that it happened (activity — project,
 * title, content and tokens are null/empty).
 */
export type SessionVisibility = "self" | "shared" | "activity";

export interface Session {
  id: string;
  developerId: string;
  /** "bot" for sessions sent with a bot API key. */
  developerKind?: DeveloperKind;
  projectPath: string | null;
  projectName: string | null;
  startedAt: string;
  endedAt: string | null;
  /** Time of the session's latest event; only set by /api/sessions/active. */
  lastEventAt?: string | null;
  /** Finished tool calls and failures so far; only set by /api/sessions/active, not for activity-only viewers. */
  toolCalls?: number;
  toolFailures?: number;
  status: "active" | "ended";
  permissionMode: string | null;
  privacyMode: PrivacyMode;
  /** Claude Code model id at session start (migration 037). */
  model?: string | null;
  /** Branch at session start; null for private sessions and older plugins. */
  gitBranch?: string | null;
  currentTitle?: string | null;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCacheCreationTokens?: number;
  totalCacheReadTokens?: number;
  /** API-equivalent list-price cost, not what a subscription plan pays. */
  estimatedCostUsd?: number;
  /** Where the token figures come from; see migration 055. */
  tokenSource?: TokenSource | null;
  visibility?: SessionVisibility;
}

/** exact: summed from the transcript. estimated: rebuilt from events. legacy: pre-0.23.0 undercount. */
export type TokenSource = "exact" | "estimated" | "legacy";

export type WsMessageType =
  | "event.new"
  | "session.update"
  | "session.title.update"
  | "developer.update"
  | "alert.triggered"
  | "ai.insight.new"
  | "ai.report.completed"
  | "ai.pattern.new"
  | "ai.antipattern.new"
  | "ai.playbook.new"
  | "ai.skill.new"
  | "ai.skill.updated"
  | "ethics.audit.new"
  | "friction.alert"
  | "subscribe"
  | "connected";

export interface SessionDetail {
  session: {
    id: string;
    developerId: string;
    developerName: string;
    developerEmail: string;
    developerKind?: DeveloperKind;
    projectPath: string | null;
    projectName: string | null;
    currentTitle?: string | null;
    startedAt: string;
    endedAt: string | null;
    status: string;
    permissionMode: string | null;
    privacyMode: PrivacyMode;
    eventCount: number;
    totalInputTokens?: number;
    totalOutputTokens?: number;
    totalCacheCreationTokens?: number;
    totalCacheReadTokens?: number;
    estimatedCostUsd?: number;
    tokenSource?: TokenSource | null;
  };
  events: Array<{
    id: string;
    event_type: string;
    payload: Record<string, unknown>;
    created_at: string;
  }>;
  visibility: SessionVisibility;
  isSelfView: boolean;
}

export interface ToolCallEntry {
  toolName: string;
  toolSubcommand?: string;
  toolInput?: Record<string, unknown>;
  success?: boolean;
  isInterrupt?: boolean;
  duration?: number;
  errorMessage?: string;
  timestamp: string;
}

export interface SessionTurn {
  prompt?: {
    /** The prompt.submit event id; search results deep-link to it. */
    eventId: string;
    content: string;
    timestamp: string;
  };
  toolCalls: ToolCallEntry[];
  agents: Array<{
    agentType: string;
    agentId: string;
    action: "start" | "stop";
    timestamp: string;
  }>;
  response?: {
    toolsUsed: string[];
    responseLength?: number;
    responseText?: string;
    timestamp: string;
  };
}

export interface WsMessage {
  type: WsMessageType;
  data: unknown;
}

export interface SessionTitle {
  id: string;
  sessionId: string;
  title: string;
  generatedAt: string;
}
