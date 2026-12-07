export type EventType =
  | "session.start"
  | "session.end"
  | "prompt.submit"
  | "tool.start"
  | "tool.complete"
  | "tool.fail"
  | "agent.start"
  | "agent.stop"
  | "response.complete"
  | "notification"
  | "compact.pending"
  | "task.completed"
  | "permission.request"
  | "worktree.create"
  | "worktree.remove"
  | "config.change"
  | "compact.complete"
  | "elicitation.request"
  | "elicitation.response"
  | "instructions.loaded"
  | "teammate.idle"
  // Added in plugin 0.15.0, for hook events Claude Code introduced after the
  // plugin was last updated. `worktree.create` / `worktree.remove` above are
  // retained deliberately: plugin versions before 0.15.0 stay installed in the
  // wild and keep sending them. The 0.15.0 plugin no longer produces them.
  | "tool.batch"
  | "prompt.expansion"
  | "response.failed"
  | "model.switch"
  | "permission.denied"
  | "task.created"
  | "cwd.change"
  | "directory.added"
  | "plugin.setup"
  // Added in plugin 0.35.0: the first time a model is used on a machine.
  | "model.first_use"
  // Added in plugin 0.38.0: background Bash commands that settled.
  | "command.background_complete";

export interface DevscopeEvent {
  id: string;
  timestamp: string;
  sessionId: string;
  developerId: string;
  developerName: string;
  developerEmail?: string;
  /** Set by the server on feed events; never read from the plugin. */
  developerKind?: "human" | "bot";
  projectPath: string;
  projectName: string;
  eventType: EventType;
  payload: EventPayload;
}

/**
 * An event as served to the dashboard (feed, WebSocket). Project fields are
 * null and the payload empty when the viewer only sees activity for the session.
 */
export type FeedEvent = Omit<DevscopeEvent, "projectPath" | "projectName"> & {
  projectPath: string | null;
  projectName: string | null;
};

export type EventPayload =
  | SessionStartPayload
  | SessionEndPayload
  | PromptEventPayload
  | ToolEventPayload
  | AgentEventPayload
  | ResponsePayload
  | NotificationPayload
  | PreCompactPayload
  | TaskCompletedPayload
  | PermissionRequestPayload
  | WorktreeCreatePayload
  | WorktreeRemovePayload
  | ConfigChangePayload
  | PostCompactPayload
  | ElicitationPayload
  | ElicitationResultPayload
  | InstructionsLoadedPayload
  | TeammateIdlePayload;

export interface SessionStartPayload {
  startType: string;
  permissionMode: string;
  privacyMode?: string;
  continued?: boolean;
  claudeSessionId?: string;
  model?: string;
  gitBranch?: string;
  gitCommit?: string;
  gitRemoteUrl?: string;
  claudeMdFiles?: Array<{
    path: string;
    hash: string;
    size: number;
    content?: string;
  }>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export interface SessionEndPayload {
  endReason: string;
  duration?: number;
  filesChanged?: string[];
  gitBranch?: string;
  gitCommit?: string;
  tokenUsage?: TokenUsage;
}

export interface PromptEventPayload {
  promptLength: number;
  isContinuation: boolean;
  promptText?: string;
}

export interface ToolEventPayload {
  toolName: string;
  toolSubcommand?: string;
  toolInput?: Record<string, unknown>;
  duration?: number;
  success?: boolean;
  errorMessage?: string;
  isInterrupt?: boolean;
  agentId?: string | null;
  // Bash only, plugin 0.38.0+ (see command_runs, migration 058).
  toolUseId?: string;
  commandSignature?: string;
  backgroundTaskId?: string;
  runInBackground?: boolean;
}

/** command.background_complete: background Bash commands that settled since the last report. */
export interface CommandBackgroundCompletePayload {
  commands: Array<{
    toolUseId: string;
    taskId?: string;
    status: "completed" | "failed" | "killed" | string;
    exitCode?: number;
    finishedAt: string;
  }>;
}

export interface AgentEventPayload {
  agentType: string;
  agentId: string;
  parentAgentId?: string | null;
  // SubagentStart only (plugin 0.31.0+): what the Agent tool call asked for.
  // `description` is never sent from private sessions.
  description?: string;
  model?: string;
  // SubagentStop only: length of the agent's last assistant message in chars.
  // We never store the raw message body — privacy-preserving signal that lets
  // us reason about subagent verbosity/output volume without surfacing content.
  lastMessageLength?: number;
  // SubagentStop only: local filesystem path to the agent's transcript JSONL.
  // Stored for local correlation (e.g. extracting token usage from the same
  // transcript later); never surfaced as raw to other developers.
  transcriptPath?: string;
}

export interface ResponsePayload {
  responseLength?: number;
  toolsUsed?: string[];
  responseText?: string;
  tokenUsage?: TokenUsage;
}

export interface NotificationPayload {
  notificationType: string;
  title: string;
  message: string;
}

export interface PreCompactPayload {
  trigger: string;
  hasCustomInstructions?: boolean;
}

export interface TaskCompletedPayload {
  taskId: string;
  taskSubject: string;
  taskDescription: string;
  teammateName: string;
  teamName: string;
}

export interface PermissionRequestPayload {
  toolName: string;
}

export interface WorktreeCreatePayload {
  worktreeName: string;
}

export interface WorktreeRemovePayload {
  worktreePath: string;
}

export interface ConfigChangePayload {
  source: string;
  filePath: string;
}

export interface PostCompactPayload {
  summary?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  reductionPercent?: number;
}

export interface ElicitationPayload {
  mcpServerName: string;
  message?: string;
}

export interface ElicitationResultPayload {
  mcpServerName: string;
  duration?: number;
  responded: boolean;
  response?: string;
}

export interface InstructionsLoadedPayload {
  files: Array<{
    path: string;
    hash: string;
    size: number;
    content?: string;
    type: "claude_md" | "rule";
  }>;
  trigger: string;
}

export interface TeammateIdlePayload {
  teammateName: string;
  teamName: string;
  agentId?: string;
  idleReason?: string;
}
