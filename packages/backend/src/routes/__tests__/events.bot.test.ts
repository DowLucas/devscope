/**
 * Bot API keys (migration 059) on the ingestion routes.
 *
 * requireApiKeyOrSession resolves a verified key to its bot_api_keys row and
 * sets `apiKeyBot`; this file starts from that context, like the other events
 * tests start from `apiKeyUserId`. What it pins down:
 *
 *   - an event sent with a bot key creates/updates the bot's own developer row
 *     (kind 'bot'), links it to the key's org, and never links it to the owner;
 *   - an event sent with a personal key behaves exactly as before;
 *   - nothing in the body (developerId, developerKind, payload flags) changes
 *     who an event is attributed to, in either direction.
 */
import { describe, expect, test, mock, beforeEach } from "bun:test";
import { Hono } from "hono";
import { dbStubs, wsHandlerStubs, developerLinkStubs } from "../../__test_helpers__/mockStubs";

const mockUpsertDeveloper = mock(() => Promise.resolve());
const mockCreateSession = mock(() => Promise.resolve());
const mockInsertEvent = mock(() => Promise.resolve({ stored: true }));

mock.module("../../db", () =>
  dbStubs({
    upsertDeveloper: mockUpsertDeveloper,
    createSession: mockCreateSession,
    endSession: mock(() => Promise.resolve()),
    insertEvent: mockInsertEvent,
    checkAlertThresholds: mock(() => Promise.resolve(null)),
    getSessionAudience: mock(() =>
      Promise.resolve({ shareDetails: false, privacyMode: null, ownerUserIds: [] as string[] }),
    ),
  }),
);

const mockBroadcastToOrg = mock(() => {});
const mockBroadcastByViewer = mock(() => {});
mock.module("../../ws/handler", () =>
  wsHandlerStubs({ broadcastToOrg: mockBroadcastToOrg, broadcastToOrgByViewer: mockBroadcastByViewer }),
);

const mockAutoLinkDeveloperToOrg = mock(() => Promise.resolve());
const mockAutoLinkUserToDeveloper = mock(() => Promise.resolve());
mock.module("../../services/developerLink", () =>
  developerLinkStubs({
    autoLinkDeveloperToOrg: mockAutoLinkDeveloperToOrg,
    autoLinkUserToDeveloper: mockAutoLinkUserToDeveloper,
  }),
);

mock.module("../../services/frictionDetector", () => ({
  evaluateFriction: mock(() => null),
  cleanupFrictionSession: mock(() => {}),
}));
mock.module("../../utils/ethicsAudit", () => ({ logEthicsEvent: mock(() => {}) }));
mock.module("../../db/commandQueries", () => ({
  recordCommandRun: mock(() => Promise.resolve()),
  settleBackgroundCommands: mock(() => Promise.resolve(0)),
}));

const { eventsRoutes } = await import("../events");
const { computeBotDeveloperId } = await import("../../services/botKeys");

function sha256Email(email: string): string {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(email.toLowerCase().trim());
  return hash.digest("hex");
}

const OWNER = { id: "user-owner", email: "lucas@example.com", name: "Lucas" };
const OWNER_DEV_ID = sha256Email(OWNER.email);
const ORG = "org-1";
const BOT = {
  keyId: "key-bot-1",
  orgId: ORG,
  ownerUserId: OWNER.id,
  name: "Oppy",
  slug: "oppy",
  developerId: computeBotDeveloperId(ORG, "oppy"),
};

/** Records every query (text + values); sessions/org lookups return the configured rows. */
function makeSql() {
  const calls: { text: string; values: unknown[] }[] = [];
  const fn = mock((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    calls.push({ text, values });
    if (text.includes("FROM sessions")) return Promise.resolve([]);
    if (text.includes("SELECT organization_id FROM organization_developer")) {
      return Promise.resolve([{ organization_id: ORG }]);
    }
    return Promise.resolve([]);
  });
  return Object.assign(fn, { calls });
}

function buildApp(sql: any, opts: { bot?: typeof BOT } = {}) {
  const app = new Hono();
  app.use("/*", async (c, next) => {
    c.set("apiKeyUserId" as never, OWNER.id as never);
    c.set("user" as never, OWNER as never);
    c.set("session" as never, { activeOrganizationId: ORG } as never);
    if (opts.bot) c.set("apiKeyBot" as never, opts.bot as never);
    await next();
  });
  app.route("/", eventsRoutes(sql));
  return app;
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: `evt-${Math.random().toString(36).slice(2)}`,
    timestamp: "2026-12-07T12:00:00Z",
    sessionId: "sess-1",
    developerId: "plugin-declared",
    developerName: "Plugin Name",
    developerEmail: "plugin@example.com",
    projectPath: "/srv/oppy",
    projectName: "oppy",
    eventType: "session.start",
    payload: {},
    ...overrides,
  };
}

async function post(app: Hono, body: unknown) {
  return app.request("/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function userLinkInserts(sql: ReturnType<typeof makeSql>) {
  return sql.calls.filter((q) => q.text.includes("user_developer_link"));
}

function botDeveloperUpserts(sql: ReturnType<typeof makeSql>) {
  return sql.calls.filter((q) => q.text.includes("INSERT INTO developers") && q.text.includes("'bot'"));
}

function orgLinkInserts(sql: ReturnType<typeof makeSql>) {
  return sql.calls.filter((q) => q.text.includes("INSERT INTO organization_developer"));
}

beforeEach(() => {
  for (const m of [
    mockUpsertDeveloper,
    mockCreateSession,
    mockInsertEvent,
    mockAutoLinkDeveloperToOrg,
    mockAutoLinkUserToDeveloper,
    mockBroadcastToOrg,
    mockBroadcastByViewer,
  ]) {
    m.mockClear();
  }
});

describe("POST /api/events with a bot key", () => {
  test("creates or updates the bot developer, linked to the key's org, never to the owner", async () => {
    const sql = makeSql();
    const res = await post(buildApp(sql, { bot: BOT }), event());
    expect(res.status).toBe(200);

    // The bot's own row, kind 'bot', named after the bot, no email.
    const upserts = botDeveloperUpserts(sql);
    expect(upserts).toHaveLength(1);
    expect(upserts[0].values).toContain(BOT.developerId);
    expect(upserts[0].values).toContain("Oppy");
    expect(upserts[0].values).not.toContain(OWNER.email);

    // Linked to the key's org...
    const orgLinks = orgLinkInserts(sql);
    expect(orgLinks).toHaveLength(1);
    expect(orgLinks[0].values).toEqual([ORG, BOT.developerId]);

    // ...and never to the owner.
    expect(userLinkInserts(sql)).toHaveLength(0);
    expect(mockAutoLinkUserToDeveloper).not.toHaveBeenCalled();
    expect(mockAutoLinkDeveloperToOrg).not.toHaveBeenCalled();
    expect(mockUpsertDeveloper).not.toHaveBeenCalled();

    // The session and the event belong to the bot.
    expect((mockCreateSession.mock.calls[0] as unknown[])[2]).toBe(BOT.developerId);
    const stored = (mockInsertEvent.mock.calls[0] as unknown[])[1] as any;
    expect(stored.developerId).toBe(BOT.developerId);
    expect(stored.developerName).toBe("Oppy");
    expect(stored.developerEmail).toBe("");
    expect(stored.developerKind).toBe("bot");
  });

  test("a body claiming to be the owner still lands on the bot", async () => {
    const sql = makeSql();
    await post(
      buildApp(sql, { bot: BOT }),
      event({ developerId: OWNER_DEV_ID, developerName: OWNER.name, developerEmail: OWNER.email, developerKind: "human" }),
    );
    const stored = (mockInsertEvent.mock.calls[0] as unknown[])[1] as any;
    expect(stored.developerId).toBe(BOT.developerId);
    expect(stored.developerEmail).toBe("");
    expect(mockUpsertDeveloper).not.toHaveBeenCalled();
    expect(userLinkInserts(sql)).toHaveLength(0);
  });

  test("refuses a session that already belongs to the owner", async () => {
    const sql = makeSql();
    sql.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      sql.calls.push({ text, values });
      if (text.includes("SELECT status, developer_id FROM sessions")) {
        return Promise.resolve([{ status: "active", developer_id: OWNER_DEV_ID }]);
      }
      return Promise.resolve([]);
    }) as any);
    const res = await post(buildApp(sql, { bot: BOT }), event({ eventType: "prompt.submit" }));
    expect(res.status).toBe(403);
    expect(mockInsertEvent).not.toHaveBeenCalled();
  });

  test("the /hook path ingests as the bot too", async () => {
    const sql = makeSql();
    const res = await buildApp(sql, { bot: BOT }).request("/hook?event=notification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "sess-hook", cwd: "/srv/oppy", message: "hi" }),
    });
    expect(res.status).toBe(200);
    const stored = (mockInsertEvent.mock.calls[0] as unknown[])[1] as any;
    expect(stored.developerId).toBe(BOT.developerId);
    expect(stored.developerKind).toBe("bot");
    expect(botDeveloperUpserts(sql)).toHaveLength(1);
    expect(userLinkInserts(sql)).toHaveLength(0);
    expect(mockUpsertDeveloper).not.toHaveBeenCalled();
    expect(mockAutoLinkUserToDeveloper).not.toHaveBeenCalled();
  });
});

describe("POST /api/events with a personal key", () => {
  test("behaves exactly as before: the owner's canonical developer, auto-linked", async () => {
    const sql = makeSql();
    const res = await post(buildApp(sql), event());
    expect(res.status).toBe(200);

    expect(mockUpsertDeveloper).toHaveBeenCalledTimes(1);
    expect((mockUpsertDeveloper.mock.calls[0] as unknown[]).slice(1)).toEqual([OWNER_DEV_ID, OWNER.name, OWNER.email]);
    expect(mockAutoLinkDeveloperToOrg).toHaveBeenCalledWith(sql, OWNER.id, OWNER_DEV_ID);
    expect(mockAutoLinkUserToDeveloper).toHaveBeenCalledWith(sql, OWNER.id, OWNER_DEV_ID);
    expect(botDeveloperUpserts(sql)).toHaveLength(0);

    const stored = (mockInsertEvent.mock.calls[0] as unknown[])[1] as any;
    expect(stored.developerId).toBe(OWNER_DEV_ID);
    expect(stored.developerKind).toBeUndefined();
  });

  test("a body claiming to be a bot, or another developer, changes nothing", async () => {
    const sql = makeSql();
    await post(
      buildApp(sql),
      event({
        developerId: BOT.developerId,
        developerName: "Oppy",
        developerEmail: "",
        developerKind: "bot",
        payload: { developerKind: "bot", isBot: true, entrypoint: "sdk-cli", botName: "Oppy" },
      }),
    );
    const stored = (mockInsertEvent.mock.calls[0] as unknown[])[1] as any;
    expect(stored.developerId).toBe(OWNER_DEV_ID);
    expect(stored.developerName).toBe(OWNER.name);
    expect(stored.developerEmail).toBe(OWNER.email);
    expect(stored.developerKind).toBeUndefined();
    expect(botDeveloperUpserts(sql)).toHaveLength(0);
    expect((mockCreateSession.mock.calls[0] as unknown[])[2]).toBe(OWNER_DEV_ID);
  });

  test("the /hook path is unchanged", async () => {
    const sql = makeSql();
    const res = await buildApp(sql).request("/hook?event=notification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "sess-hook", cwd: "/x/y", developer_kind: "bot" }),
    });
    expect(res.status).toBe(200);
    const stored = (mockInsertEvent.mock.calls[0] as unknown[])[1] as any;
    expect(stored.developerId).toBe(OWNER_DEV_ID);
    expect(stored.developerKind).toBeUndefined();
    expect(botDeveloperUpserts(sql)).toHaveLength(0);
  });
});
