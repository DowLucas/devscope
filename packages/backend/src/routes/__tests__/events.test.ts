import { describe, expect, test, mock, beforeEach } from "bun:test";
import { Hono } from "hono";
import { dbStubs, wsHandlerStubs, developerLinkStubs } from "../../__test_helpers__/mockStubs";

// ---------------------------------------------------------------------------
// Mocks -- must be set up BEFORE importing the module under test
// ---------------------------------------------------------------------------

const mockUpsertDeveloper = mock(() => Promise.resolve());
const mockCreateSession = mock(() => Promise.resolve());
const mockEndSession = mock(() => Promise.resolve());
const mockInsertEvent = mock(() => Promise.resolve({ stored: true }));
const mockGetRecentEvents = mock(() => Promise.resolve([] as any[]));
const mockCheckAlertThresholds = mock(() => Promise.resolve(null as any));
const mockApplyUsageSnapshot = mock(() => Promise.resolve());
const mockUpdateSessionTokens = mock(() => Promise.resolve());
const mockGetSessionAudience = mock(() =>
  Promise.resolve({ shareDetails: false, privacyMode: null as string | null, ownerUserIds: [] as string[] }),
);

mock.module("../../db", () => dbStubs({
  upsertDeveloper: mockUpsertDeveloper,
  createSession: mockCreateSession,
  endSession: mockEndSession,
  insertEvent: mockInsertEvent,
  getRecentEvents: mockGetRecentEvents,
  checkAlertThresholds: mockCheckAlertThresholds,
  getSessionAudience: mockGetSessionAudience,
  applyUsageSnapshot: mockApplyUsageSnapshot,
  updateSessionTokens: mockUpdateSessionTokens,
}));

const mockBroadcastToOrg = mock(() => {});
// Per-viewer broadcasts: record the teammate copy like a plain org broadcast so
// assertions on what the org receives cover both paths.
const mockBroadcastByViewer = mock(
  (orgId: string, _owners: string[], _ownerMsg: unknown, teammateMsg: unknown) => {
    if (teammateMsg) (mockBroadcastToOrg as any)(orgId, teammateMsg);
  },
);

mock.module("../../ws/handler", () => wsHandlerStubs({
  broadcastToOrg: mockBroadcastToOrg,
  broadcastToOrgByViewer: mockBroadcastByViewer,
}));

const mockAutoLinkDeveloperToOrg = mock(() => Promise.resolve());

mock.module("../../services/developerLink", () => developerLinkStubs({
  autoLinkDeveloperToOrg: mockAutoLinkDeveloperToOrg,
}));

mock.module("../../services/frictionDetector", () => ({
  evaluateFriction: mock(() => null),
  cleanupFrictionSession: mock(() => {}),
}));

mock.module("../../utils/ethicsAudit", () => ({
  logEthicsEvent: mock(() => {}),
}));

const mockRecordCommandRun = mock(() => Promise.resolve());
const mockSettleBackgroundCommands = mock(() => Promise.resolve(0));
mock.module("../../db/commandQueries", () => ({
  recordCommandRun: mockRecordCommandRun,
  settleBackgroundCommands: mockSettleBackgroundCommands,
}));

// Import AFTER mocks are registered
const { eventsRoutes } = await import("../events");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Create a mock sql tagged-template function that returns configurable results.
 *
 * The route calls sql as a tagged template in two places:
 * 1. `sql\`SELECT status FROM sessions WHERE id = ...\`` — session lookup
 * 2. `sql\`SELECT organization_id FROM organization_developer WHERE ...\`` — org lookup
 *
 * We use `_setSessionRows` and `_setOrgRows` to control results. The mock
 * dispatches based on the query text (checking for "sessions" or "organization_developer").
 */
function makeMockSql(
  sessionRows: unknown[] = [],
  orgRows: unknown[] = [],
) {
  let sRows = sessionRows;
  let oRows = orgRows;

  const fn = mock((strings: TemplateStringsArray, ..._values: unknown[]) => {
    const query = strings.join("?");
    if (query.includes("sessions")) {
      return Promise.resolve(sRows);
    }
    if (query.includes("organization_developer")) {
      return Promise.resolve(oRows);
    }
    return Promise.resolve([]);
  });

  (fn as any)._setSessionRows = (r: unknown[]) => {
    sRows = r;
  };
  (fn as any)._setOrgRows = (r: unknown[]) => {
    oRows = r;
  };

  return fn as typeof fn & {
    _setSessionRows: (r: unknown[]) => void;
    _setOrgRows: (r: unknown[]) => void;
  };
}

/** sha256("alice@example.com") — must match computeDeveloperId behavior. */
const ALICE_DEV_ID =
  "ff8d9819fc0e12bf0d24892e45987e249a28dce836a85cad60e28eaaa8c6d976";

/** Default test user used by buildApp() when no overrides are passed. */
const DEFAULT_TEST_USER = {
  id: "user-owner-default",
  name: "Alice",
  email: "alice@example.com",
};

/** A valid event body for POST / */
function validEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: "evt-1",
    timestamp: "2026-03-03T12:00:00Z",
    sessionId: "sess-1",
    // Body-declared developerId is treated as advisory by the route; the
    // server overwrites it with SHA256(authUser.email) on insert (DEV-90).
    // Keeping an arbitrary value here documents that override.
    developerId: "abc123def456",
    developerName: "Alice",
    developerEmail: "alice@example.com",
    projectPath: "/home/user/project",
    projectName: "my-project",
    eventType: "session.start",
    payload: {},
    ...overrides,
  };
}

/**
 * Build a Hono app that optionally sets apiKeyUserId and orgDeveloperIds
 * on context (mimicking auth + orgScope middleware), then mounts the events
 * routes.
 *
 * DEV-90: POST /api/events now requires an authenticated API-key owner with
 * an auth email; the route overwrites the body's developerId with
 * SHA256(authUser.email) before persisting. To keep the bulk of the existing
 * test suite focused on event-lifecycle behavior rather than auth plumbing,
 * we default-inject DEFAULT_TEST_USER. Tests that intentionally exercise the
 * unauthenticated path opt out by passing `apiKeyUserId: null` and/or
 * `user: null`.
 */
function buildApp(
  sql: any,
  opts: {
    apiKeyUserId?: string | null;
    orgDeveloperIds?: string[];
    user?: { id?: string; name?: string; email?: string } | null;
    session?: { activeOrganizationId?: string };
  } = {},
) {
  const app = new Hono();

  const apiKeyUserId =
    opts.apiKeyUserId === null
      ? undefined
      : opts.apiKeyUserId ?? DEFAULT_TEST_USER.id;
  const user =
    opts.user === null ? undefined : opts.user ?? DEFAULT_TEST_USER;

  app.use("/*", async (c, next) => {
    if (apiKeyUserId !== undefined) {
      c.set("apiKeyUserId" as never, apiKeyUserId as never);
    }
    if (opts.orgDeveloperIds !== undefined) {
      c.set("orgDeveloperIds" as never, opts.orgDeveloperIds as never);
    }
    if (user !== undefined) {
      c.set("user" as never, user as never);
    }
    if (opts.session !== undefined) {
      c.set("session" as never, opts.session as never);
    }
    await next();
  });

  app.route("/", eventsRoutes(sql));
  return app;
}

// ---------------------------------------------------------------------------
// POST / -- Event ingestion
// ---------------------------------------------------------------------------

describe("POST /events", () => {
  beforeEach(() => {
    mockUpsertDeveloper.mockReset();
    mockUpsertDeveloper.mockImplementation(() => Promise.resolve());
    mockCreateSession.mockReset();
    mockCreateSession.mockImplementation(() => Promise.resolve());
    mockEndSession.mockReset();
    mockEndSession.mockImplementation(() => Promise.resolve());
    mockInsertEvent.mockReset();
    mockInsertEvent.mockImplementation(() => Promise.resolve({ stored: true }));
    mockCheckAlertThresholds.mockReset();
    mockCheckAlertThresholds.mockImplementation(() => Promise.resolve(null));
    mockBroadcastToOrg.mockReset();
    mockBroadcastByViewer.mockClear();
    mockGetSessionAudience.mockClear();
    mockGetSessionAudience.mockImplementation(() =>
      Promise.resolve({ shareDetails: false, privacyMode: null, ownerUserIds: [] }),
    );
    mockAutoLinkDeveloperToOrg.mockReset();
    mockAutoLinkDeveloperToOrg.mockImplementation(() => Promise.resolve());
  });

  // -----------------------------------------------------------------------
  // Validation
  // -----------------------------------------------------------------------

  test("rejects empty body with 400", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
  });

  test("rejects body missing required fields with 400", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "evt-1" }), // missing everything else
    });

    expect(res.status).toBe(400);
  });

  test("rejects invalid eventType with 400", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "invalid.type" })),
    });

    expect(res.status).toBe(400);
  });

  // The plugin drops 4xx events instead of queueing them (retrying a malformed
  // event would just fill the retry buffer), so an event type missing from the
  // enum is silently lost rather than delayed. Pin the whole 0.15.0 set.
  test.each([
    "tool.batch",
    "prompt.expansion",
    "response.failed",
    "model.switch",
    "permission.denied",
    "task.created",
    "cwd.change",
    "directory.added",
    "plugin.setup",
  ])("accepts eventType %s (added in plugin 0.15.0)", async (eventType) => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType })),
    });

    expect(res.status).not.toBe(400);
  });

  test("accepts eventType model.first_use (added in plugin 0.35.0)", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "model.first_use" })),
    });

    expect(res.status).not.toBe(400);
  });

  test("accepts eventType command.background_complete (added in plugin 0.38.0)", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "command.background_complete", payload: { commands: [] } })),
    });

    expect(res.status).not.toBe(400);
  });

  // Pre-0.15.0 plugins stay installed and keep sending these; dropping them
  // from the enum would turn their events into 400s.
  test.each(["worktree.create", "worktree.remove"])(
    "still accepts legacy eventType %s from older plugins",
    async (eventType) => {
      const sql = makeMockSql();
      const app = buildApp(sql);

      const res = await app.request("/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validEvent({ eventType })),
      });

      expect(res.status).not.toBe(400);
    },
  );

  test("rejects empty id with 400", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ id: "" })),
    });

    expect(res.status).toBe(400);
  });

  // -----------------------------------------------------------------------
  // Valid session.start event
  // -----------------------------------------------------------------------

  test("accepts valid event and returns { ok: true }", async () => {
    const sql = makeMockSql([], []); // no existing session, no org rows
    const app = buildApp(sql);

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("calls upsertDeveloper with correct arguments", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);
    const event = validEvent();

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });

    expect(mockUpsertDeveloper).toHaveBeenCalledTimes(1);
    // DEV-90: route overwrites the body's developerId with the canonical
    // SHA256(authUser.email) before upserting.
    expect(mockUpsertDeveloper).toHaveBeenCalledWith(
      sql,
      ALICE_DEV_ID,
      "Alice",
      "alice@example.com",
    );
  });

  test("calls createSession for session.start when no existing session", async () => {
    const sql = makeMockSql([], []); // no existing session
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect(mockCreateSession).toHaveBeenCalledWith(
      sql,
      "sess-1",
      ALICE_DEV_ID,
      "/home/user/project",
      "my-project",
      null, // permissionMode not set in default payload
      null, // privacyMode not set in default payload
      1, // DEV-76: CURRENT_SALT_VERSION stamped on the session row
      null, // DEV-93: model not set in default payload
      null, // git branch not set in default payload
    );
  });

  test("passes permissionMode and privacyMode from session.start payload to createSession", async () => {
    const sql = makeMockSql([], []);
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({ payload: { permissionMode: "plan", privacyMode: "private" } }),
      ),
    });

    expect(mockCreateSession).toHaveBeenCalledWith(
      sql,
      "sess-1",
      ALICE_DEV_ID,
      "/home/user/project",
      "my-project",
      "plan",
      "private",
      1, // DEV-76: CURRENT_SALT_VERSION
      null, // DEV-93: model not set in this payload
      null, // private sessions never store the git branch
    );
  });

  test("passes model from session.start payload through to createSession (DEV-93)", async () => {
    const sql = makeMockSql([], []);
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({ payload: { model: "claude-sonnet-4-20250514" } }),
      ),
    });

    expect(mockCreateSession).toHaveBeenCalledWith(
      sql,
      "sess-1",
      ALICE_DEV_ID,
      "/home/user/project",
      "my-project",
      null,
      null,
      1,
      "claude-sonnet-4-20250514", // DEV-93: model id round-trips from payload to createSession
      null,
    );
  });

  test("passes gitBranch from session.start payload to createSession", async () => {
    const sql = makeMockSql([], []);
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ payload: { gitBranch: "feat/topology" } })),
    });

    expect(mockCreateSession.mock.calls.at(-1)?.[9]).toBe("feat/topology");
  });

  test("drops gitBranch from a private session.start", async () => {
    const sql = makeMockSql([], []);
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ payload: { gitBranch: "feat/secret", privacyMode: "private" } })),
    });

    expect(mockCreateSession.mock.calls.at(-1)?.[9]).toBeNull();
  });

  // -----------------------------------------------------------------------
  // DEV-76: salt distribution on session.start
  // -----------------------------------------------------------------------

  test("session.start response includes salt + salt_version when active org is resolved", async () => {
    const originalKey = process.env.PRIVACY_SALT_KEY;
    process.env.PRIVACY_SALT_KEY = "test-salt-key";
    try {
      const sql = makeMockSql([], []);
      const app = buildApp(sql, { session: { activeOrganizationId: "org-abc" } });

      const res = await app.request("/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validEvent()),
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; salt?: string; salt_version?: number };
      expect(body.ok).toBe(true);
      expect(body.salt_version).toBe(1);
      expect(body.salt).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      if (originalKey === undefined) delete process.env.PRIVACY_SALT_KEY;
      else process.env.PRIVACY_SALT_KEY = originalKey;
    }
  });

  test("session.start salt is stable across requests for the same org", async () => {
    const originalKey = process.env.PRIVACY_SALT_KEY;
    process.env.PRIVACY_SALT_KEY = "test-salt-key";
    try {
      const app = buildApp(makeMockSql([], []), { session: { activeOrganizationId: "org-abc" } });

      const a = (await (
        await app.request("/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(validEvent({ id: "evt-a", sessionId: "s-a" })),
        })
      ).json()) as { salt?: string };

      const b = (await (
        await app.request("/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(validEvent({ id: "evt-b", sessionId: "s-b" })),
        })
      ).json()) as { salt?: string };

      expect(a.salt).toBe(b.salt!);
    } finally {
      if (originalKey === undefined) delete process.env.PRIVACY_SALT_KEY;
      else process.env.PRIVACY_SALT_KEY = originalKey;
    }
  });

  test("session.start salt differs across orgs", async () => {
    const originalKey = process.env.PRIVACY_SALT_KEY;
    process.env.PRIVACY_SALT_KEY = "test-salt-key";
    try {
      const appA = buildApp(makeMockSql([], []), { session: { activeOrganizationId: "org-a" } });
      const appB = buildApp(makeMockSql([], []), { session: { activeOrganizationId: "org-b" } });

      const a = (await (
        await appA.request("/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(validEvent({ id: "evt-a", sessionId: "s-a" })),
        })
      ).json()) as { salt?: string };

      const b = (await (
        await appB.request("/", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(validEvent({ id: "evt-b", sessionId: "s-b" })),
        })
      ).json()) as { salt?: string };

      expect(a.salt).not.toBe(b.salt);
    } finally {
      if (originalKey === undefined) delete process.env.PRIVACY_SALT_KEY;
      else process.env.PRIVACY_SALT_KEY = originalKey;
    }
  });

  test("non-session.start events do not return a salt", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], []);
    const app = buildApp(sql, { session: { activeOrganizationId: "org-abc" } });

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ id: "evt-2", eventType: "prompt.submit" })),
    });

    const body = (await res.json()) as Record<string, unknown>;
    expect(body.salt).toBeUndefined();
    expect(body.salt_version).toBeUndefined();
  });

  test("session.start with no resolvable org omits salt fields", async () => {
    const sql = makeMockSql([], []);
    const app = buildApp(sql); // no session set → no activeOrganizationId

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.salt).toBeUndefined();
    expect(body.salt_version).toBeUndefined();
  });

  test("strips a `salt` field from event.payload before insertEvent (defense-in-depth)", async () => {
    const sql = makeMockSql([], []);
    const app = buildApp(sql, { session: { activeOrganizationId: "org-abc" } });

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({ payload: { salt: "leaked-salt-should-not-persist", salt_version: 1 } }),
      ),
    });

    const persistedEvent = mockInsertEvent.mock.calls[0]?.[1] as { payload?: Record<string, unknown> } | undefined;
    expect(persistedEvent?.payload).toBeDefined();
    expect(persistedEvent!.payload).not.toHaveProperty("salt");
    // salt_version is allowed to flow through (it's part of the wire contract once DEV-74 lands)
    expect(persistedEvent!.payload!.salt_version).toBe(1);
  });

  test("calls insertEvent with the event", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);
    const event = validEvent();

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });

    expect(mockInsertEvent).toHaveBeenCalledTimes(1);
    // insertEvent receives the parsed event object
    const calledWith = mockInsertEvent.mock.calls[0];
    expect(calledWith[0]).toBe(sql);
    expect(calledWith[1]).toMatchObject({
      id: "evt-1",
      sessionId: "sess-1",
      eventType: "session.start",
    });
  });

  // -----------------------------------------------------------------------
  // Idempotency (DEV-11 Bet A workstream 1)
  // -----------------------------------------------------------------------

  test("re-sending the same event id is a no-op (duplicate response, no broadcast)", async () => {
    // Simulate ON CONFLICT DO NOTHING returning zero rows: the row already
    // existed, so insertEvent reports stored: false. The handler must skip
    // post-insert side-effects (broadcasts, snapshots) and signal duplicate
    // back to the caller so the plugin can clear its retry buffer.
    mockInsertEvent.mockImplementation(() => Promise.resolve({ stored: false }));

    const sql = makeMockSql([], [{ organization_id: "org-1" }]);
    const app = buildApp(sql);
    const event = validEvent();

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, duplicate: true });

    // The DB write was attempted (idempotency happens at the DB layer)
    expect(mockInsertEvent).toHaveBeenCalledTimes(1);

    // ...but no broadcast happened because the event was already stored.
    expect(mockBroadcastToOrg).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // Auto-link developer to org
  // -----------------------------------------------------------------------

  test("calls autoLinkDeveloperToOrg when apiKeyUserId is set", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql, { apiKeyUserId: "user-owner-1" });

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    expect(mockAutoLinkDeveloperToOrg).toHaveBeenCalledTimes(1);
    // DEV-90: autoLink uses the canonical SHA256(authUser.email), not the
    // body-declared developerId.
    expect(mockAutoLinkDeveloperToOrg).toHaveBeenCalledWith(
      sql,
      "user-owner-1",
      ALICE_DEV_ID,
    );
  });

  test("rejects with 401 when apiKeyUserId is absent (DEV-90)", async () => {
    const sql = makeMockSql();
    // Opt out of the default-injected auth context.
    const app = buildApp(sql, { apiKeyUserId: null, user: null });

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    expect(res.status).toBe(401);
    expect(mockAutoLinkDeveloperToOrg).not.toHaveBeenCalled();
    expect(mockInsertEvent).not.toHaveBeenCalled();
  });

  test("rejects with 401 when authenticated user has no email (DEV-90)", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql, {
      apiKeyUserId: "user-owner-1",
      user: { id: "user-owner-1", name: "Alice" }, // missing email
    });

    const res = await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    expect(res.status).toBe(401);
    expect(mockInsertEvent).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // Session reactivation (ended session receiving new events)
  // -----------------------------------------------------------------------

  test("reactivates an ended session by calling createSession", async () => {
    const sql = makeMockSql(
      [{ status: "ended", developer_id: ALICE_DEV_ID }], // existing session is ended
      [],
    );
    const app = buildApp(sql);

    // Send a non-session.start event to an ended session
    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "prompt.submit" })),
    });

    expect(mockCreateSession).toHaveBeenCalledTimes(1);
  });

  test("does NOT create session when active session exists and event is not session.start", async () => {
    const sql = makeMockSql(
      [{ status: "active", developer_id: ALICE_DEV_ID }], // existing active session
      [],
    );
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "prompt.submit" })),
    });

    expect(mockCreateSession).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // session.end handling
  // -----------------------------------------------------------------------

  test("calls endSession on session.end without continuation reason", async () => {
    const sql = makeMockSql(
      [{ status: "active", developer_id: ALICE_DEV_ID }], // session exists and is active
      [],
    );
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({
          eventType: "session.end",
          payload: { endReason: "user_exit" },
        }),
      ),
    });

    expect(mockEndSession).toHaveBeenCalledTimes(1);
    expect(mockEndSession).toHaveBeenCalledWith(sql, "sess-1", ALICE_DEV_ID);
  });

  test("does NOT call endSession when endReason is a continuation (clear)", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], []);
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({
          eventType: "session.end",
          payload: { endReason: "clear" },
        }),
      ),
    });

    expect(mockEndSession).not.toHaveBeenCalled();
  });

  test("does NOT call endSession when endReason is resume", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], []);
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({
          eventType: "session.end",
          payload: { endReason: "resume" },
        }),
      ),
    });

    expect(mockEndSession).not.toHaveBeenCalled();
  });

  test("does NOT call endSession when endReason is compact", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], []);
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({
          eventType: "session.end",
          payload: { endReason: "compact" },
        }),
      ),
    });

    expect(mockEndSession).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // Broadcasting
  // -----------------------------------------------------------------------

  test("broadcasts session.update and event.new to developer orgs on session.start", async () => {
    const sql = makeMockSql(
      [], // no existing session
      [{ organization_id: "org-abc" }], // developer belongs to org-abc
    );
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    // Should broadcast: session.update (active), developer.update, event.new
    const calls = mockBroadcastToOrg.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(3);

    const messages = calls.map((c: any) => c[1]);
    const types = messages.map((m: any) => m.type);

    expect(types).toContain("session.update");
    expect(types).toContain("developer.update");
    expect(types).toContain("event.new");

    // All broadcasts go to org-abc
    for (const call of calls) {
      expect(call[0]).toBe("org-abc");
    }
  });

  test("does NOT broadcast when developer has no org", async () => {
    const sql = makeMockSql(
      [], // no existing session
      [], // no org rows
    );
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    expect(mockBroadcastToOrg).not.toHaveBeenCalled();
  });

  test("broadcasts session.update with ended status on session.end", async () => {
    const sql = makeMockSql(
      [{ status: "active", developer_id: ALICE_DEV_ID }],
      [{ organization_id: "org-xyz" }],
    );
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({
          eventType: "session.end",
          payload: { endReason: "user_exit" },
        }),
      ),
    });

    const calls = mockBroadcastToOrg.mock.calls;
    const messages = calls.map((c: any) => c[1]);

    const sessionUpdate = messages.find(
      (m: any) => m.type === "session.update",
    );
    expect(sessionUpdate).toBeDefined();
    expect(sessionUpdate.data.status).toBe("ended");
  });

  async function broadcastPrompt(audience: { shareDetails: boolean; privacyMode: string | null }) {
    mockBroadcastToOrg.mockClear();
    mockBroadcastByViewer.mockClear();
    mockGetSessionAudience.mockImplementation(() => Promise.resolve({ ...audience, ownerUserIds: ["user-owner"] }));
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], [{ organization_id: "org-1" }]);
    const app = buildApp(sql);
    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({
          eventType: "prompt.submit",
          payload: { promptText: "secret", promptLength: 6, transcriptPath: "/home/a/t.jsonl" },
        }),
      ),
    });
    const call = mockBroadcastByViewer.mock.calls.find((c: any) => c[2].type === "event.new") as any[];
    return { owners: call[1], owner: call[2], teammate: call[3] };
  }

  test("event.new: teammates get activity only when the owner has not opted in", async () => {
    const { teammate } = await broadcastPrompt({ shareDetails: false, privacyMode: "standard" });
    expect(teammate.data.payload).toEqual({});
    expect(teammate.data.projectName).toBeNull();
    expect(teammate.data.projectPath).toBeNull();
    expect(teammate.data.eventType).toBe("prompt.submit");
  });

  test("event.new: the owner's own connections always get the full event", async () => {
    const { owners, owner } = await broadcastPrompt({ shareDetails: false, privacyMode: "private" });
    expect(owners).toEqual(["user-owner"]);
    expect(owner.data.payload).toEqual({ promptText: "secret", promptLength: 6, transcriptPath: "/home/a/t.jsonl" });
    expect(owner.data.projectName).not.toBeNull();
  });

  test("event.new: teammates get content when the owner opted in", async () => {
    const { teammate } = await broadcastPrompt({ shareDetails: true, privacyMode: "standard" });
    expect(teammate.data.payload).toEqual({ promptText: "secret", promptLength: 6 });
    expect(teammate.data.projectName).not.toBeNull();
  });

  test("event.new: private sessions stay activity-only for teammates even when opted in", async () => {
    const { teammate } = await broadcastPrompt({ shareDetails: true, privacyMode: "private" });
    expect(teammate.data.payload).toEqual({});
  });

  test("event.new: an audience lookup failure falls back to activity-only and still stores the event", async () => {
    mockGetSessionAudience.mockImplementation(() => Promise.reject(new Error("db down")));
    const res = await buildApp(makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], [{ organization_id: "org-1" }])).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "prompt.submit", payload: { promptText: "secret", promptLength: 6 } })),
    });
    expect(res.status).toBe(200);
    const call = mockBroadcastByViewer.mock.calls.at(-1) as any[];
    expect(call[1]).toEqual([]);
    expect(call[3].data.payload).toEqual({});
  });

  // -----------------------------------------------------------------------
  // tool.fail alert thresholds
  // -----------------------------------------------------------------------

  test("checks alert thresholds on tool.fail event", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], []);
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({
          eventType: "tool.fail",
          payload: { toolName: "Read" },
        }),
      ),
    });

    expect(mockCheckAlertThresholds).toHaveBeenCalledTimes(1);
    expect(mockCheckAlertThresholds).toHaveBeenCalledWith(
      sql,
      "sess-1",
      "Read",
    );
  });

  test("broadcasts alert when checkAlertThresholds returns data", async () => {
    const alertData = {
      id: "alert-1",
      toolName: "Read",
      threshold: 5,
      count: 6,
    };
    mockCheckAlertThresholds.mockImplementation(() =>
      Promise.resolve(alertData),
    );

    const sql = makeMockSql(
      [{ status: "active", developer_id: ALICE_DEV_ID }],
      [{ organization_id: "org-alert" }],
    );
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        validEvent({
          eventType: "tool.fail",
          payload: { toolName: "Read" },
        }),
      ),
    });

    // Owner always gets it; opted-out owner → teammates get nothing.
    const call = mockBroadcastByViewer.mock.calls.find((c: any) => c[2].type === "alert.triggered") as any[];
    expect(call[0]).toBe("org-alert");
    expect(call[2].data).toEqual(alertData);
    expect(call[3]).toBeNull();
  });

  test("broadcasts alert to teammates when the owner shares the session", async () => {
    mockCheckAlertThresholds.mockImplementation(() => Promise.resolve({ id: "alert-2" }));
    mockGetSessionAudience.mockImplementation(() =>
      Promise.resolve({ shareDetails: true, privacyMode: "standard", ownerUserIds: [] }),
    );
    await buildApp(makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], [{ organization_id: "org-alert" }])).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "tool.fail", payload: { toolName: "Read" } })),
    });
    const alertMsg = mockBroadcastToOrg.mock.calls.map((c: any) => c[1]).find((m: any) => m.type === "alert.triggered");
    expect(alertMsg.data).toEqual({ id: "alert-2" });
  });

  test("does NOT check alert thresholds for non tool.fail events", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], []);
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "prompt.submit" })),
    });

    expect(mockCheckAlertThresholds).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // Optional developerEmail
  // -----------------------------------------------------------------------

  test("ignores body's developerEmail and uses auth-user email (DEV-90)", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    const event = validEvent();
    delete (event as any).developerEmail;

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });

    // DEV-90: developerEmail is sourced from the API-key owner's auth account,
    // not the request body. zValidator's optional/default-empty fallback is
    // intentionally bypassed by the overwrite.
    expect(mockUpsertDeveloper).toHaveBeenCalledWith(
      sql,
      ALICE_DEV_ID,
      "Alice",
      "alice@example.com",
    );
  });

  // -----------------------------------------------------------------------
  // Multiple orgs broadcasting
  // -----------------------------------------------------------------------

  test("broadcasts to all developer orgs", async () => {
    const sql = makeMockSql(
      [], // no existing session
      [{ organization_id: "org-1" }, { organization_id: "org-2" }],
    );
    const app = buildApp(sql);

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    const orgIds = mockBroadcastToOrg.mock.calls.map((c: any) => c[0]);
    expect(orgIds).toContain("org-1");
    expect(orgIds).toContain("org-2");
  });

  // -----------------------------------------------------------------------
  // DEV-68: first-event WS broadcast race
  // -----------------------------------------------------------------------

  test("awaits autoLinkDeveloperToOrg so a fresh developer's first event broadcasts", async () => {
    // Regression for DEV-68. Previously autoLinkDeveloperToOrg was
    // fire-and-forget, so the very first event from a brand-new developerId
    // was persisted but not broadcast — the WS fan-out in
    // runPostInsertHandlers queried organization_developer before the link
    // insert had landed, devOrgs came back empty, and broadcastToOrg was
    // never called. Subsequent events from the same dev id worked because
    // the row was now in place.
    const sql = makeMockSql([], []); // no existing session, no org rows initially

    // Simulate the link insert landing on a macrotask boundary — AFTER all
    // synchronous microtasks. If the route still fires-and-forgets the link
    // (buggy version), runPostInsertHandlers will see orgRows = [] and
    // broadcast nothing. If the route awaits the link (fix), the org row is
    // in place before the broadcast fan-out runs.
    mockAutoLinkDeveloperToOrg.mockImplementation(async () => {
      await new Promise<void>((r) => setTimeout(r, 0));
      sql._setOrgRows([{ organization_id: "org-fresh" }]);
    });

    const app = buildApp(sql, { apiKeyUserId: "user-owner-1" });

    await app.request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });

    expect(mockAutoLinkDeveloperToOrg).toHaveBeenCalledTimes(1);
    // The broadcast must reach the just-linked org bucket.
    const orgIds = mockBroadcastToOrg.mock.calls.map((c: any) => c[0]);
    expect(orgIds).toContain("org-fresh");
    // event.new in particular must fire — that's the user-visible bug.
    const types = mockBroadcastToOrg.mock.calls.map(
      (c: any) => (c[1] as any).type,
    );
    expect(types).toContain("event.new");
  });
});

// ---------------------------------------------------------------------------
// POST /hook -- Claude Code HTTP hook ingestion (DEV-24: SHA256(email) namespace)
// ---------------------------------------------------------------------------

describe("POST /events/hook", () => {
  // sha256("alice@example.com") — must match computeDeveloperId behavior.
  const ALICE_DEV_ID =
    "ff8d9819fc0e12bf0d24892e45987e249a28dce836a85cad60e28eaaa8c6d976";

  beforeEach(() => {
    mockUpsertDeveloper.mockReset();
    mockUpsertDeveloper.mockImplementation(() => Promise.resolve());
    mockInsertEvent.mockReset();
    mockInsertEvent.mockImplementation(() => Promise.resolve({ stored: true }));
    mockCreateSession.mockReset();
    mockCreateSession.mockImplementation(() => Promise.resolve());
    mockAutoLinkDeveloperToOrg.mockReset();
    mockAutoLinkDeveloperToOrg.mockImplementation(() => Promise.resolve());
  });

  test("derives developerId from SHA256(authUser.email), not apikey-<userId>", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql, {
      apiKeyUserId: "user-owner-1",
      user: { id: "user-owner-1", name: "Alice", email: "alice@example.com" },
    });

    const res = await app.request("/hook?event=notification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "sess-hook-1",
        cwd: "/home/alice/proj",
        tool_name: "Bash",
      }),
    });

    expect(res.status).toBe(200);
    expect(mockUpsertDeveloper).toHaveBeenCalledTimes(1);
    expect(mockUpsertDeveloper).toHaveBeenCalledWith(
      sql,
      ALICE_DEV_ID,
      "Alice",
      "alice@example.com",
    );
    expect(mockAutoLinkDeveloperToOrg).toHaveBeenCalledWith(
      sql,
      "user-owner-1",
      ALICE_DEV_ID,
    );
    // The inserted event must carry the canonical developerId.
    const insertedEvent = (mockInsertEvent.mock.calls[0] as any[])[1];
    expect(insertedEvent.developerId).toBe(ALICE_DEV_ID);
    expect(insertedEvent.developerEmail).toBe("alice@example.com");
    expect(insertedEvent.developerId.startsWith("apikey-")).toBe(false);
  });

  test("rejects when API key auth is missing", async () => {
    const sql = makeMockSql();
    // Opt out of buildApp's default-injected auth context.
    const app = buildApp(sql, { apiKeyUserId: null, user: null });

    const res = await app.request("/hook?event=notification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "s", cwd: "/x" }),
    });

    expect(res.status).toBe(401);
    expect(mockInsertEvent).not.toHaveBeenCalled();
  });

  test("rejects when apiKeyUserId is set but auth user has no email", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql, {
      apiKeyUserId: "user-owner-1",
      user: { id: "user-owner-1", name: "Alice" }, // missing email
    });

    const res = await app.request("/hook?event=notification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "s", cwd: "/x" }),
    });

    expect(res.status).toBe(401);
    expect(mockInsertEvent).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // DEV-68: first-event WS broadcast race (hook path)
  // -----------------------------------------------------------------------

  test("awaits autoLinkDeveloperToOrg so a fresh developer's first hook event broadcasts", async () => {
    // Regression for DEV-68 on the /hook path. Mirrors the POST / case:
    // both ingestion paths must broadcast the very first event from a
    // brand-new developerId, not just persist it.
    const sql = makeMockSql([], []);

    mockBroadcastToOrg.mockReset();
    mockAutoLinkDeveloperToOrg.mockImplementation(async () => {
      await new Promise<void>((r) => setTimeout(r, 0));
      sql._setOrgRows([{ organization_id: "org-fresh-hook" }]);
    });

    const app = buildApp(sql, {
      apiKeyUserId: "user-owner-1",
      user: { id: "user-owner-1", name: "Alice", email: "alice@example.com" },
    });

    const res = await app.request("/hook?event=notification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session_id: "sess-hook-fresh",
        cwd: "/home/alice/proj",
      }),
    });

    expect(res.status).toBe(200);
    expect(mockAutoLinkDeveloperToOrg).toHaveBeenCalledTimes(1);
    const orgIds = mockBroadcastToOrg.mock.calls.map((c: any) => c[0]);
    expect(orgIds).toContain("org-fresh-hook");
    const types = mockBroadcastToOrg.mock.calls.map(
      (c: any) => (c[1] as any).type,
    );
    expect(types).toContain("event.new");
  });
});

// ---------------------------------------------------------------------------
// Cross-tenant session injection guard
// ---------------------------------------------------------------------------

describe("session ownership (cross-tenant injection)", () => {
  const OTHER_DEV_ID = "0".repeat(64);

  beforeEach(() => {
    mockUpsertDeveloper.mockReset();
    mockUpsertDeveloper.mockImplementation(() => Promise.resolve());
    mockCreateSession.mockReset();
    mockCreateSession.mockImplementation(() => Promise.resolve());
    mockEndSession.mockReset();
    mockEndSession.mockImplementation(() => Promise.resolve());
    mockInsertEvent.mockReset();
    mockInsertEvent.mockImplementation(() => Promise.resolve({ stored: true }));
    mockBroadcastToOrg.mockReset();
  });

  function expectNoWrites() {
    expect(mockCreateSession).not.toHaveBeenCalled();
    expect(mockEndSession).not.toHaveBeenCalled();
    expect(mockInsertEvent).not.toHaveBeenCalled();
    expect(mockBroadcastToOrg).not.toHaveBeenCalled();
  }

  for (const eventType of ["session.start", "session.end", "compact.complete", "prompt.submit"]) {
    test(`POST / ${eventType} on a foreign session -> 403, nothing written`, async () => {
      const sql = makeMockSql([{ status: "active", developer_id: OTHER_DEV_ID }], [{ organization_id: "org-1" }]);
      const res = await buildApp(sql).request("/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validEvent({ eventType, payload: {} })),
      });
      expect(res.status).toBe(403);
      expectNoWrites();
    });
  }

  test("POST / on a foreign ENDED session is also rejected (no reactivation)", async () => {
    const sql = makeMockSql([{ status: "ended", developer_id: OTHER_DEV_ID }], []);
    const res = await buildApp(sql).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "prompt.submit" })),
    });
    expect(res.status).toBe(403);
    expectNoWrites();
  });

  test("POST / on own session -> 200 and event inserted", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], []);
    const res = await buildApp(sql).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "prompt.submit" })),
    });
    expect(res.status).toBe(200);
    expect(mockInsertEvent).toHaveBeenCalledTimes(1);
  });

  test("POST / own session.end passes the developer id to endSession", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], []);
    const res = await buildApp(sql).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "session.end", payload: {} })),
    });
    expect(res.status).toBe(200);
    expect(mockEndSession).toHaveBeenCalledWith(sql, "sess-1", ALICE_DEV_ID);
  });

  test("POST / with an unknown session id creates it", async () => {
    const sql = makeMockSql([], []);
    const res = await buildApp(sql).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent()),
    });
    expect(res.status).toBe(200);
    expect(mockCreateSession).toHaveBeenCalledTimes(1);
    expect((mockCreateSession.mock.calls[0] as any[])[2]).toBe(ALICE_DEV_ID);
    expect(mockInsertEvent).toHaveBeenCalledTimes(1);
  });

  test("POST /hook on a foreign session -> 403, nothing written", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: OTHER_DEV_ID }], []);
    const res = await buildApp(sql).request("/hook?event=notification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "sess-victim", cwd: "/x" }),
    });
    expect(res.status).toBe(403);
    expectNoWrites();
  });

  test("POST /hook on own session -> 200", async () => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }], []);
    const res = await buildApp(sql).request("/hook?event=notification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "sess-own", cwd: "/x" }),
    });
    expect(res.status).toBe(200);
    expect(mockInsertEvent).toHaveBeenCalledTimes(1);
  });

  test("POST /hook with a new session id creates it", async () => {
    const sql = makeMockSql([], []);
    const res = await buildApp(sql).request("/hook?event=notification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "sess-new", cwd: "/x" }),
    });
    expect(res.status).toBe(200);
    expect(mockCreateSession).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// GET /recent -- Recent events
// ---------------------------------------------------------------------------

describe("GET /events/recent", () => {
  beforeEach(() => {
    mockGetRecentEvents.mockReset();
    mockGetRecentEvents.mockImplementation(() => Promise.resolve([]));
  });

  test("returns mapped events with camelCase fields", async () => {
    const dbRows = [
      {
        id: "evt-1",
        created_at: "2026-03-03T12:00:00Z",
        session_id: "sess-1",
        developer_id: "dev-aaa",
        developer_name: "Alice",
        developer_email: "alice@example.com",
        project_path: "/home/user/project",
        project_name: "my-project",
        owner_share_details: true,
        event_type: "session.start",
        payload: {},
      },
    ];
    mockGetRecentEvents.mockImplementation(() => Promise.resolve(dbRows));

    const sql = makeMockSql();
    const app = buildApp(sql, { orgDeveloperIds: ["dev-aaa"] });

    const res = await app.request("/recent");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual([
      {
        id: "evt-1",
        timestamp: "2026-03-03T12:00:00Z",
        sessionId: "sess-1",
        developerId: "dev-aaa",
        developerName: "Alice",
        developerEmail: "alice@example.com",
        developerKind: "human",
        projectPath: "/home/user/project",
        projectName: "my-project",
        eventType: "session.start",
        payload: {},
      },
    ]);
  });

  test("passes limit and orgDeveloperIds to getRecentEvents", async () => {
    const sql = makeMockSql();
    const devIds = ["dev-111", "dev-222"];
    const app = buildApp(sql, { orgDeveloperIds: devIds });

    await app.request("/recent?limit=10");

    expect(mockGetRecentEvents).toHaveBeenCalledTimes(1);
    expect(mockGetRecentEvents).toHaveBeenCalledWith(sql, 10, devIds);
  });

  test("uses default limit of 50 when not specified", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    await app.request("/recent");

    expect(mockGetRecentEvents).toHaveBeenCalledWith(sql, 50, undefined);
  });

  test("clamps limit to max 500", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    await app.request("/recent?limit=9999");

    expect(mockGetRecentEvents).toHaveBeenCalledWith(sql, 500, undefined);
  });

  test("uses default when limit is invalid", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    await app.request("/recent?limit=abc");

    expect(mockGetRecentEvents).toHaveBeenCalledWith(sql, 50, undefined);
  });

  test("returns empty array when no events", async () => {
    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/recent");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toEqual([]);
  });

  test("returns activity-only events for owners who have not opted in", async () => {
    const dbRows = [
      {
        id: "evt-1",
        created_at: "2026-03-03T12:00:00Z",
        session_id: "sess-1",
        developer_id: "dev-aaa",
        developer_name: "Alice",
        developer_email: "alice@example.com",
        project_path: "/home/user/project",
        project_name: "my-project",
        event_type: "prompt.submit",
        payload: { promptText: "secret", promptLength: 6 },
      },
    ];
    mockGetRecentEvents.mockImplementation(() => Promise.resolve(dbRows));

    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/recent");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body[0].payload).toEqual({});
    expect(body[0].projectName).toBeNull();
    expect(body[0].developerName).toBe("Alice");
  });

  test("returns full events for owners who opted in", async () => {
    mockGetRecentEvents.mockImplementation(() => Promise.resolve([{
      id: "evt-1",
      created_at: "2026-03-03T12:00:00Z",
      session_id: "sess-1",
      developer_id: "dev-aaa",
      developer_name: "Alice",
      developer_email: "alice@example.com",
      project_path: "/home/user/project",
      project_name: "my-project",
      privacy_mode: "standard",
      owner_share_details: true,
      event_type: "prompt.submit",
      payload: { promptText: "shared", promptLength: 6 },
    }]));

    const res = await buildApp(makeMockSql()).request("/recent");
    const body = await res.json();

    expect(body[0].payload).toEqual({ promptText: "shared", promptLength: 6 });
    expect(body[0].projectName).toBe("my-project");
  });

  test("parses string payload from DB row", async () => {
    const dbRows = [
      {
        id: "evt-2",
        created_at: "2026-03-03T13:00:00Z",
        session_id: "sess-2",
        developer_id: "dev-bbb",
        developer_name: "Bob",
        developer_email: "bob@example.com",
        project_path: "/home/bob/project",
        project_name: "other-project",
        owner_share_details: true,
        event_type: "tool.complete",
        payload: JSON.stringify({ toolName: "Bash", duration: 1200 }),
      },
    ];
    mockGetRecentEvents.mockImplementation(() => Promise.resolve(dbRows));

    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/recent");
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body[0].payload).toEqual({ toolName: "Bash", duration: 1200 });
  });

  test("handles null developer_id gracefully", async () => {
    const dbRows = [
      {
        id: "evt-3",
        created_at: "2026-03-03T14:00:00Z",
        session_id: "sess-3",
        developer_id: null,
        developer_name: "Unknown",
        developer_email: null,
        project_path: null,
        project_name: "orphan-project",
        owner_share_details: true,
        event_type: "notification",
        payload: {},
      },
    ];
    mockGetRecentEvents.mockImplementation(() => Promise.resolve(dbRows));

    const sql = makeMockSql();
    const app = buildApp(sql);

    const res = await app.request("/recent");
    const body = await res.json();

    expect(res.status).toBe(200);
    // developer_id null → fallback to ""
    expect(body[0].developerId).toBe("");
    // project_path null → fallback to ""
    expect(body[0].projectPath).toBe("");
  });
});

describe("token usage on response.complete", () => {
  const snapshot = {
    transcriptId: "cc-1",
    byModel: {
      "claude-opus-5-5": { input: 10, output: 500, cacheWrite5m: 0, cacheWrite1h: 2000, cacheRead: 90000, calls: 3 },
    },
  };
  const legacy = { inputTokens: 2, outputTokens: 50, cacheCreationTokens: 10, cacheReadTokens: 40000 };

  beforeEach(() => {
    mockApplyUsageSnapshot.mockClear();
    mockUpdateSessionTokens.mockClear();
  });

  const post = (payload: Record<string, unknown>) => {
    const sql = makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }]);
    return buildApp(sql).request("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validEvent({ eventType: "response.complete", payload })),
    });
  };

  test("an exact snapshot is stored and the legacy figure ignored", async () => {
    const res = await post({ responseLength: 10, tokenUsage: legacy, usageSnapshot: snapshot });
    expect(res.status).toBe(200);
    expect(mockApplyUsageSnapshot).toHaveBeenCalledTimes(1);
    expect((mockApplyUsageSnapshot.mock.calls[0] as any[]).slice(1)).toEqual(["sess-1", snapshot]);
    expect(mockUpdateSessionTokens).not.toHaveBeenCalled();
  });

  test("an old plugin's tokenUsage still takes the legacy path", async () => {
    await post({ responseLength: 10, tokenUsage: legacy });
    expect(mockUpdateSessionTokens).toHaveBeenCalledTimes(1);
    expect(mockApplyUsageSnapshot).not.toHaveBeenCalled();
  });

  test("a malformed snapshot falls back to the legacy path and never breaks ingestion", async () => {
    const res = await post({ responseLength: 10, tokenUsage: legacy, usageSnapshot: { transcriptId: "x", byModel: { m: { input: -1 } } } });
    expect(res.status).toBe(200);
    expect(mockApplyUsageSnapshot).not.toHaveBeenCalled();
    expect(mockUpdateSessionTokens).toHaveBeenCalledTimes(1);
  });
});

describe("command timing (command_runs)", () => {
  beforeEach(() => {
    mockRecordCommandRun.mockClear();
    mockSettleBackgroundCommands.mockClear();
    mockInsertEvent.mockImplementation(() => Promise.resolve({ stored: true }));
  });

  const post = (app: Hono, body: unknown) =>
    app.request("/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  test("records every tool.complete and tool.fail", async () => {
    const app = buildApp(makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }]));
    for (const eventType of ["tool.complete", "tool.fail"]) {
      const res = await post(app, validEvent({
        id: `evt-${eventType}`,
        eventType,
        payload: { toolName: "Bash", duration: 1200, toolUseId: "toolu_1", commandSignature: "bun test" },
      }));
      expect(res.status).toBe(200);
    }
    expect(mockRecordCommandRun).toHaveBeenCalledTimes(2);
    const [, event] = mockRecordCommandRun.mock.calls[0] as unknown as [unknown, any];
    expect(event.developerId).toBe(ALICE_DEV_ID);
    expect(event.payload.commandSignature).toBe("bun test");
  });

  test("a failing recordCommandRun does not fail ingestion", async () => {
    mockRecordCommandRun.mockImplementationOnce(() => Promise.reject(new Error("db down")));
    const app = buildApp(makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }]));
    const res = await post(app, validEvent({ eventType: "tool.complete", payload: { toolName: "Bash" } }));
    expect(res.status).toBe(200);
  });

  test("a duplicate event is not recorded twice", async () => {
    mockInsertEvent.mockImplementationOnce(() => Promise.resolve({ stored: false }));
    const app = buildApp(makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }]));
    await post(app, validEvent({ eventType: "tool.complete", payload: { toolName: "Bash" } }));
    expect(mockRecordCommandRun).not.toHaveBeenCalled();
  });

  test("command.background_complete settles the sender's own runs", async () => {
    const app = buildApp(makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }]));
    const commands = [
      { toolUseId: "toolu_bg", taskId: "b1", status: "completed", exitCode: 0, finishedAt: "2026-03-03T12:05:00.000Z" },
    ];
    const res = await post(app, validEvent({ eventType: "command.background_complete", payload: { commands } }));
    expect(res.status).toBe(200);
    expect(mockSettleBackgroundCommands).toHaveBeenCalledTimes(1);
    const [, devId, settled] = mockSettleBackgroundCommands.mock.calls[0] as unknown as [unknown, string, unknown];
    expect(devId).toBe(ALICE_DEV_ID);
    expect(settled).toEqual(commands);
    expect(mockRecordCommandRun).not.toHaveBeenCalled();
  });

  test("a malformed command.background_complete settles nothing", async () => {
    const app = buildApp(makeMockSql([{ status: "active", developer_id: ALICE_DEV_ID }]));
    const res = await post(app, validEvent({
      eventType: "command.background_complete",
      payload: { commands: [{ toolUseId: "toolu_bg", status: "completed", finishedAt: "x", command: "rm -rf /" }] },
    }));
    expect(res.status).toBe(200);
    expect(mockSettleBackgroundCommands).not.toHaveBeenCalled();
  });
});
