import { describe, expect, test, mock, beforeEach } from "bun:test";
import { Hono } from "hono";
import { dbStubs, developerLinkStubs } from "../../__test_helpers__/mockStubs";

// ---------------------------------------------------------------------------
// Mocks — must be set up BEFORE importing the module under test
// ---------------------------------------------------------------------------

const mockGetAllSessions = mock(() => Promise.resolve([] as any[]));
const mockGetActiveSessions = mock(() => Promise.resolve([] as any[]));
const mockGetActiveAgents = mock(() => Promise.resolve([] as any[]));
const mockGetSessionDetail = mock(() => Promise.resolve(null as any));
const mockGetSessionTitleHistory = mock(() => Promise.resolve([] as any[]));

mock.module("../../db", () => dbStubs({
  getAllSessions: mockGetAllSessions,
  getActiveSessions: mockGetActiveSessions,
  getActiveAgents: mockGetActiveAgents,
  getSessionDetail: mockGetSessionDetail,
  getSessionTitleHistory: mockGetSessionTitleHistory,
}));

const mockGetAllDeveloperIdsForUser = mock(() => Promise.resolve([] as string[]));

mock.module("../../services/developerLink", () => developerLinkStubs({
  getAllDeveloperIdsForUser: mockGetAllDeveloperIdsForUser,
}));

// Import AFTER mocks are registered
const { sessionsRoutes } = await import("../sessions");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Fake sql object — the real queries are mocked, so this is just passed through. */
const fakeSql = {} as any;

/**
 * Build a test Hono app that injects context variables (orgDeveloperIds, user)
 * via middleware, then mounts the sessions routes.
 */
function buildApp(opts: { orgDeveloperIds?: string[]; user?: any } = {}) {
  const app = new Hono();

  // Middleware to inject context vars the routes expect
  app.use("/sessions/*", async (c, next) => {
    if (opts.orgDeveloperIds !== undefined) {
      c.set("orgDeveloperIds" as never, opts.orgDeveloperIds as never);
    }
    if (opts.user !== undefined) {
      c.set("user" as never, opts.user as never);
    }
    await next();
  });

  app.route("/sessions", sessionsRoutes(fakeSql));
  return app;
}

/** Make a session row in the snake_case shape returned by DB queries. */
function makeSessionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "sess-1",
    developer_id: "dev-aaa",
    project_path: "/home/user/project",
    project_name: "my-project",
    started_at: "2026-03-01T10:00:00Z",
    ended_at: null,
    status: "active",
    permission_mode: "default",
    developer_name: "Alice",
    developer_email: "alice@example.com",
    event_count: 5,
    context_clear_count: 1,
    current_title: "Fixing auth bug",
    privacy_mode: "standard",
    owner_share_details: true,
    ...overrides,
  };
}

/** Make an event row as returned by DB queries. */
function makeEventRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "evt-1",
    event_type: "tool.use",
    payload: { toolName: "Read", promptText: "secret prompt", toolInput: "secret input" },
    created_at: "2026-03-01T10:01:00Z",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  mockGetAllSessions.mockReset();
  mockGetActiveSessions.mockReset();
  mockGetActiveAgents.mockReset();
  mockGetSessionDetail.mockReset();
  mockGetSessionTitleHistory.mockReset();
  mockGetAllDeveloperIdsForUser.mockReset();

  // Restore default implementations
  mockGetAllSessions.mockImplementation(() => Promise.resolve([]));
  mockGetActiveSessions.mockImplementation(() => Promise.resolve([]));
  mockGetActiveAgents.mockImplementation(() => Promise.resolve([]));
  mockGetSessionDetail.mockImplementation(() => Promise.resolve(null));
  mockGetSessionTitleHistory.mockImplementation(() => Promise.resolve([]));
  mockGetAllDeveloperIdsForUser.mockImplementation(() => Promise.resolve([]));
});

// ---------------------------------------------------------------------------
// GET /sessions (getAllSessions)
// ---------------------------------------------------------------------------

describe("GET /sessions", () => {
  test("returns empty array when no sessions exist", async () => {
    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    const res = await app.request("/sessions");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test("returns mapped sessions with camelCase keys", async () => {
    const row = makeSessionRow();
    mockGetAllSessions.mockImplementation(() => Promise.resolve([row]));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    const res = await app.request("/sessions");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toHaveLength(1);
    expect(body[0]).toEqual({
      id: "sess-1",
      developerId: "dev-aaa",
      projectPath: "/home/user/project",
      projectName: "my-project",
      startedAt: "2026-03-01T10:00:00Z",
      endedAt: null,
      lastEventAt: null,
      status: "active",
      permissionMode: "default",
      privacyMode: "standard",
      model: null,
      gitBranch: null,
      developerName: "Alice",
      developerEmail: "alice@example.com",
      developerKind: "human",
      eventCount: 5,
      contextClearCount: 1,
      currentTitle: "Fixing auth bug",
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheCreationTokens: 0,
      totalCacheReadTokens: 0,
      estimatedCostUsd: 0,
      tokenSource: null,
      visibility: "shared",
    });
  });

  test("passes orgDeveloperIds to getAllSessions", async () => {
    const devIds = ["dev-aaa", "dev-bbb"];
    const app = buildApp({ orgDeveloperIds: devIds });
    await app.request("/sessions");

    expect(mockGetAllSessions).toHaveBeenCalledWith(fakeSql, 50, devIds);
  });

  test("uses default limit of 50", async () => {
    const app = buildApp();
    await app.request("/sessions");

    expect(mockGetAllSessions).toHaveBeenCalledWith(fakeSql, 50, undefined);
  });

  test("respects custom limit query param", async () => {
    const app = buildApp();
    await app.request("/sessions?limit=10");

    expect(mockGetAllSessions).toHaveBeenCalledWith(fakeSql, 10, undefined);
  });

  test("clamps limit to max 500", async () => {
    const app = buildApp();
    await app.request("/sessions?limit=9999");

    expect(mockGetAllSessions).toHaveBeenCalledWith(fakeSql, 500, undefined);
  });

  test("uses default limit for invalid limit value", async () => {
    const app = buildApp();
    await app.request("/sessions?limit=abc");

    expect(mockGetAllSessions).toHaveBeenCalledWith(fakeSql, 50, undefined);
  });

  test("defaults contextClearCount to 0 when missing", async () => {
    const row = makeSessionRow({ context_clear_count: undefined });
    mockGetAllSessions.mockImplementation(() => Promise.resolve([row]));

    const app = buildApp();
    const res = await app.request("/sessions");
    const body = await res.json();

    expect(body[0].contextClearCount).toBe(0);
  });

  test("defaults currentTitle to null when missing", async () => {
    const row = makeSessionRow({ current_title: undefined });
    mockGetAllSessions.mockImplementation(() => Promise.resolve([row]));

    const app = buildApp();
    const res = await app.request("/sessions");
    const body = await res.json();

    expect(body[0].currentTitle).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// GET /sessions/active
// ---------------------------------------------------------------------------

describe("GET /sessions/active", () => {
  test("returns empty array when no active sessions", async () => {
    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    const res = await app.request("/sessions/active");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test("returns active sessions with empty activeAgents when no agents", async () => {
    const row = makeSessionRow({ status: "active" });
    mockGetActiveSessions.mockImplementation(() => Promise.resolve([row]));
    mockGetActiveAgents.mockImplementation(() => Promise.resolve([]));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    const res = await app.request("/sessions/active");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toHaveLength(1);
    expect(body[0].activeAgents).toEqual([]);
    expect(body[0].id).toBe("sess-1");
  });

  test("groups agents by session ID", async () => {
    const sess1 = makeSessionRow({ id: "sess-1" });
    const sess2 = makeSessionRow({ id: "sess-2", developer_id: "dev-bbb" });
    mockGetActiveSessions.mockImplementation(() => Promise.resolve([sess1, sess2]));

    const agents = [
      { agent_id: "agent-1", agent_type: "sub", session_id: "sess-1", started_at: "2026-03-01T10:05:00Z" },
      { agent_id: "agent-2", agent_type: "main", session_id: "sess-1", started_at: "2026-03-01T10:06:00Z" },
      { agent_id: "agent-3", agent_type: "sub", session_id: "sess-2", started_at: "2026-03-01T10:07:00Z" },
    ];
    mockGetActiveAgents.mockImplementation(() => Promise.resolve(agents));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa", "dev-bbb"] });
    const res = await app.request("/sessions/active");
    const body = await res.json();

    expect(body).toHaveLength(2);

    // sess-1 should have 2 agents
    const s1 = body.find((s: any) => s.id === "sess-1");
    expect(s1.activeAgents).toHaveLength(2);
    expect(s1.activeAgents[0]).toEqual({
      agentId: "agent-1",
      agentType: "sub",
      description: null,
      model: null,
      sessionId: "sess-1",
      startedAt: "2026-03-01T10:05:00Z",
    });

    // sess-2 should have 1 agent
    const s2 = body.find((s: any) => s.id === "sess-2");
    expect(s2.activeAgents).toHaveLength(1);
    expect(s2.activeAgents[0].agentId).toBe("agent-3");
  });

  test("returns lastEventAt, also for a teammate's activity-only session", async () => {
    const own = makeSessionRow({ id: "sess-1", last_event_at: "2026-03-01T10:09:00Z" });
    const teammate = makeSessionRow({
      id: "sess-2",
      developer_id: "dev-bbb",
      owner_share_details: false,
      last_event_at: "2026-03-01T10:08:00Z",
    });
    mockGetActiveSessions.mockImplementation(() => Promise.resolve([own, teammate]));
    mockGetActiveAgents.mockImplementation(() => Promise.resolve([]));
    mockGetAllDeveloperIdsForUser.mockImplementation(() => Promise.resolve(["dev-aaa"]));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa", "dev-bbb"], user: { id: "user-1" } });
    const body = await (await app.request("/sessions/active")).json();

    expect(body.find((s: any) => s.id === "sess-1").lastEventAt).toBe("2026-03-01T10:09:00Z");
    const s2 = body.find((s: any) => s.id === "sess-2");
    expect(s2.lastEventAt).toBe("2026-03-01T10:08:00Z");
    expect(s2.projectName).toBeNull();
  });

  test("returns agent description and model, but no agents for an activity-only session", async () => {
    const own = makeSessionRow({ id: "sess-1" });
    const teammate = makeSessionRow({ id: "sess-2", developer_id: "dev-bbb", owner_share_details: false });
    mockGetActiveSessions.mockImplementation(() => Promise.resolve([own, teammate]));
    mockGetActiveAgents.mockImplementation(() => Promise.resolve([
      { agent_id: "a1", agent_type: "Explore", description: "Map the code", model: "haiku", session_id: "sess-1", started_at: "2026-03-01T10:05:00Z" },
      { agent_id: "a2", agent_type: "Explore", description: "Their task", model: "haiku", session_id: "sess-2", started_at: "2026-03-01T10:05:00Z" },
    ]));
    mockGetAllDeveloperIdsForUser.mockImplementation(() => Promise.resolve(["dev-aaa"]));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa", "dev-bbb"], user: { id: "user-1" } });
    const body = await (await app.request("/sessions/active")).json();

    const s1 = body.find((s: any) => s.id === "sess-1");
    expect(s1.activeAgents[0]).toMatchObject({ description: "Map the code", model: "haiku" });
    expect(body.find((s: any) => s.id === "sess-2").activeAgents).toEqual([]);
  });

  test("returns tool counts for visible sessions only", async () => {
    const own = makeSessionRow({ id: "sess-1", tool_calls: 12, tool_failures: 2 });
    const teammate = makeSessionRow({ id: "sess-2", developer_id: "dev-bbb", owner_share_details: false, tool_calls: 7, tool_failures: 1 });
    mockGetActiveSessions.mockImplementation(() => Promise.resolve([own, teammate]));
    mockGetActiveAgents.mockImplementation(() => Promise.resolve([]));
    mockGetAllDeveloperIdsForUser.mockImplementation(() => Promise.resolve(["dev-aaa"]));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa", "dev-bbb"], user: { id: "user-1" } });
    const body = await (await app.request("/sessions/active")).json();

    expect(body.find((s: any) => s.id === "sess-1")).toMatchObject({ toolCalls: 12, toolFailures: 2 });
    const s2 = body.find((s: any) => s.id === "sess-2");
    expect(s2.toolCalls).toBeUndefined();
    expect(s2.toolFailures).toBeUndefined();
  });

  test("passes orgDeveloperIds to getActiveSessions", async () => {
    const devIds = ["dev-aaa"];
    const app = buildApp({ orgDeveloperIds: devIds });
    await app.request("/sessions/active");

    expect(mockGetActiveSessions).toHaveBeenCalledWith(fakeSql, devIds);
  });
});

// ---------------------------------------------------------------------------
// GET /sessions/:id (session detail)
// ---------------------------------------------------------------------------

describe("GET /sessions/:id", () => {
  test("returns 404 when session not found", async () => {
    mockGetSessionDetail.mockImplementation(() => Promise.resolve(null));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    const res = await app.request("/sessions/nonexistent");

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toEqual({ error: "Session not found" });
  });

  test("returns 404 when session developer not in orgDeveloperIds (access control)", async () => {
    const session = makeSessionRow({ developer_id: "dev-other" });
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );

    // orgDeveloperIds does NOT include "dev-other"
    const app = buildApp({ orgDeveloperIds: ["dev-aaa", "dev-bbb"] });
    const res = await app.request("/sessions/sess-1");

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toEqual({ error: "Session not found" });
  });

  test("allows access when orgDeveloperIds is undefined (no org scope)", async () => {
    const session = makeSessionRow();
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );

    // No orgDeveloperIds set
    const app = buildApp({ user: { id: "user-1" } });
    const res = await app.request("/sessions/sess-1");

    expect(res.status).toBe(200);
  });

  test("returns 404 when the org has no developers (empty list is not 'unscoped')", async () => {
    const session = makeSessionRow();
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );

    const app = buildApp({ orgDeveloperIds: [], user: { id: "user-1" } });
    const res = await app.request("/sessions/sess-1");

    expect(res.status).toBe(404);
  });

  test("returns session detail with mapped session when developer is in org", async () => {
    const session = makeSessionRow({ developer_id: "dev-aaa" });
    const event = makeEventRow();
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [event] })
    );

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"], user: { id: "user-1" } });
    const res = await app.request("/sessions/sess-1");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.session.developerId).toBe("dev-aaa");
    expect(body.session.projectName).toBe("my-project");
    expect(body.events).toHaveLength(1);
    expect(body.events[0].id).toBe("evt-1");
    expect(body.events[0].event_type).toBe("tool.use");
  });

  test("exposes session.model when persisted on the row (DEV-93)", async () => {
    const session = makeSessionRow({
      developer_id: "dev-aaa",
      model: "claude-sonnet-4-20250514",
    });
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"], user: { id: "user-1" } });
    const res = await app.request("/sessions/sess-1");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.session.model).toBe("claude-sonnet-4-20250514");
  });

  test("exposes session.model as null when the row has no model (DEV-93)", async () => {
    const session = makeSessionRow({ developer_id: "dev-aaa" }); // no model field
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"], user: { id: "user-1" } });
    const res = await app.request("/sessions/sess-1");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.session.model).toBeNull();
  });

  // -----------------------------------------------------------------------
  // Visibility: self / shared (opted in) / activity (opted out or private)
  // -----------------------------------------------------------------------

  async function viewDetail(sessionOverrides: Record<string, unknown>, viewerDevIds: string[], events?: any[]) {
    const session = makeSessionRow({ developer_id: "dev-aaa", ...sessionOverrides });
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: events ?? [makeEventRow()] })
    );
    mockGetAllDeveloperIdsForUser.mockImplementation(() => Promise.resolve(viewerDevIds));
    const app = buildApp({ orgDeveloperIds: ["dev-aaa", "dev-bbb"], user: { id: "user-1" } });
    const res = await app.request("/sessions/sess-1");
    expect(res.status).toBe(200);
    return res.json();
  }

  test("self: owner sees everything even when opted out and private", async () => {
    const body = await viewDetail({ owner_share_details: false, privacy_mode: "private" }, ["dev-aaa"]);
    expect(body.visibility).toBe("self");
    expect(body.isSelfView).toBe(true);
    expect(body.session.projectName).toBe("my-project");
    expect(body.events[0].payload.promptText).toBe("secret prompt");
  });

  test("shared: teammate of an opted-in owner sees content, project and title", async () => {
    const body = await viewDetail({ owner_share_details: true, estimated_cost_usd: 1.25 }, ["dev-bbb"]);
    expect(body.visibility).toBe("shared");
    expect(body.isSelfView).toBe(false);
    expect(body.session.projectName).toBe("my-project");
    expect(body.session.currentTitle).toBe("Fixing auth bug");
    expect(body.session.estimatedCostUsd).toBe(1.25);
    expect(body.events[0].payload.promptText).toBe("secret prompt");
    expect(body.events[0].payload.toolInput).toBe("secret input");
  });

  test("activity: teammate of an opted-out owner sees identity and timing only", async () => {
    const body = await viewDetail({ owner_share_details: false, estimated_cost_usd: 1.25 }, ["dev-bbb"]);
    expect(body.visibility).toBe("activity");
    expect(body.session.developerName).toBe("Alice");
    expect(body.session.status).toBe("active");
    expect(body.session.projectName).toBeNull();
    expect(body.session.projectPath).toBeNull();
    expect(body.session.currentTitle).toBeNull();
    expect(body.session.model).toBeNull();
    expect(body.session.estimatedCostUsd).toBe(0);
    expect(body.events[0]).toEqual({
      id: "evt-1", event_type: "tool.use", created_at: "2026-03-01T10:01:00Z", payload: {},
    });
  });

  test("activity: private sessions stay hidden from teammates even when opted in", async () => {
    const body = await viewDetail({ owner_share_details: true, privacy_mode: "private" }, ["dev-bbb"]);
    expect(body.visibility).toBe("activity");
    expect(body.session.projectName).toBeNull();
  });

  test("activity: a viewer with no developer link is treated as a teammate", async () => {
    const body = await viewDetail({ owner_share_details: false }, []);
    expect(body.visibility).toBe("activity");
  });

  test("parses JSON string payloads", async () => {
    const body = await viewDetail({}, ["dev-aaa"], [
      makeEventRow({ payload: JSON.stringify({ toolName: "Write", promptText: "hidden" }) }),
    ]);
    expect(body.events[0].payload.toolName).toBe("Write");
    expect(body.events[0].payload.promptText).toBe("hidden");
  });
});

describe("GET /sessions list visibility", () => {
  test("redacts opted-out teammates' sessions and keeps the viewer's own", async () => {
    mockGetAllSessions.mockImplementation(() => Promise.resolve([
      makeSessionRow({ id: "mine", developer_id: "dev-bbb", owner_share_details: false }),
      makeSessionRow({ id: "theirs", developer_id: "dev-aaa", owner_share_details: false }),
      makeSessionRow({ id: "shared", developer_id: "dev-ccc", owner_share_details: true }),
    ]));
    mockGetAllDeveloperIdsForUser.mockImplementation(() => Promise.resolve(["dev-bbb"]));

    const res = await buildApp({ user: { id: "user-2" } }).request("/sessions");
    const body = await res.json();

    expect(body.map((s: any) => [s.id, s.visibility, s.projectName])).toEqual([
      ["mine", "self", "my-project"],
      ["theirs", "activity", null],
      ["shared", "shared", "my-project"],
    ]);
  });

  test("lists never carry other people's tokens or cost, even when shared", async () => {
    mockGetAllSessions.mockImplementation(() => Promise.resolve([
      makeSessionRow({ id: "mine", developer_id: "dev-bbb", estimated_cost_usd: 2, total_input_tokens: 10 }),
      makeSessionRow({ id: "shared", developer_id: "dev-ccc", owner_share_details: true, estimated_cost_usd: 3, total_input_tokens: 20 }),
    ]));
    mockGetAllDeveloperIdsForUser.mockImplementation(() => Promise.resolve(["dev-bbb"]));

    const body = await (await buildApp({ user: { id: "user-2" } }).request("/sessions")).json();

    expect(body.map((s: any) => [s.id, s.estimatedCostUsd, s.totalInputTokens])).toEqual([
      ["mine", 2, 10],
      ["shared", 0, 0],
    ]);
  });
});

// ---------------------------------------------------------------------------
// GET /sessions/:id/titles
// ---------------------------------------------------------------------------

describe("GET /sessions/:id/titles", () => {
  test("returns no titles to teammates of an opted-out owner", async () => {
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session: makeSessionRow({ owner_share_details: false }), events: [] })
    );
    mockGetSessionTitleHistory.mockImplementation(() =>
      Promise.resolve([{ id: 1, session_id: "sess-1", title: "Secret work", generated_at: "2026-03-01T10:05:00Z" }])
    );
    mockGetAllDeveloperIdsForUser.mockImplementation(() => Promise.resolve(["dev-bbb"]));

    const res = await buildApp({ orgDeveloperIds: ["dev-aaa", "dev-bbb"], user: { id: "user-2" } })
      .request("/sessions/sess-1/titles");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    expect(mockGetSessionTitleHistory).not.toHaveBeenCalled();
  });

  test("returns 404 when session not found", async () => {
    mockGetSessionDetail.mockImplementation(() => Promise.resolve(null));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    const res = await app.request("/sessions/nonexistent/titles");

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Session not found" });
  });

  test("returns 404 when session developer not in orgDeveloperIds", async () => {
    const session = makeSessionRow({ developer_id: "dev-other" });
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    const res = await app.request("/sessions/sess-1/titles");

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Session not found" });
  });

  test("returns empty array when no titles exist", async () => {
    const session = makeSessionRow({ developer_id: "dev-aaa" });
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );
    mockGetSessionTitleHistory.mockImplementation(() => Promise.resolve([]));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    const res = await app.request("/sessions/sess-1/titles");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual([]);
  });

  test("returns mapped title history with camelCase keys", async () => {
    const session = makeSessionRow({ developer_id: "dev-aaa" });
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );

    const titles = [
      { id: "t-1", session_id: "sess-1", title: "Initial title", generated_at: "2026-03-01T10:00:00Z" },
      { id: "t-2", session_id: "sess-1", title: "Updated title", generated_at: "2026-03-01T10:30:00Z" },
    ];
    mockGetSessionTitleHistory.mockImplementation(() => Promise.resolve(titles));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    const res = await app.request("/sessions/sess-1/titles");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toHaveLength(2);
    expect(body[0]).toEqual({
      id: "t-1",
      sessionId: "sess-1",
      title: "Initial title",
      generatedAt: "2026-03-01T10:00:00Z",
    });
    expect(body[1]).toEqual({
      id: "t-2",
      sessionId: "sess-1",
      title: "Updated title",
      generatedAt: "2026-03-01T10:30:00Z",
    });
  });

  test("returns 404 when the org has no developers", async () => {
    const session = makeSessionRow({ developer_id: "dev-aaa" });
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );
    mockGetSessionTitleHistory.mockImplementation(() => Promise.resolve([]));

    const app = buildApp({ orgDeveloperIds: [] });
    const res = await app.request("/sessions/sess-1/titles");

    expect(res.status).toBe(404);
  });

  test("passes correct session ID to getSessionTitleHistory", async () => {
    const session = makeSessionRow({ developer_id: "dev-aaa" });
    mockGetSessionDetail.mockImplementation(() =>
      Promise.resolve({ session, events: [] })
    );
    mockGetSessionTitleHistory.mockImplementation(() => Promise.resolve([]));

    const app = buildApp({ orgDeveloperIds: ["dev-aaa"] });
    await app.request("/sessions/my-session-id/titles");

    expect(mockGetSessionTitleHistory).toHaveBeenCalledWith(fakeSql, "my-session-id");
  });
});
