/**
 * Bots (migration 059) never count in team or per-person metrics by default.
 *
 * Runs the real orgScopeMiddleware in front of the insights routes: the org
 * has two people and one bot, and the metric queries must see the people only
 * unless the request opts in with `include_bots=1` or is made with a bot key.
 */
import { describe, expect, test, mock, beforeEach } from "bun:test";
import { Hono } from "hono";
import { dbStubs, developerLinkStubs } from "../../__test_helpers__/mockStubs";

const mockTokenSummary = mock(() => Promise.resolve({ total_input_tokens: 0 } as any));
const mockTeamActivity = mock(() => Promise.resolve([] as any[]));
const mockActivity = mock(() => Promise.resolve([] as any[]));

mock.module("../../db", () =>
  dbStubs({
    getSessionTokenUsageSummary: mockTokenSummary,
    getTeamActivitySummary: mockTeamActivity,
    getDeveloperActivityOverTime: mockActivity,
  }),
);

const HUMAN_A = "a".repeat(64);
const HUMAN_B = "b".repeat(64);
const BOT_ID = "bot:org-1:oppy";

mock.module("../../services/developerLink", () =>
  developerLinkStubs({
    getOrgDeveloperIds: mock(() => Promise.resolve([HUMAN_A, HUMAN_B, BOT_ID])),
    getAllDeveloperIdsForUser: mock(() => Promise.resolve([HUMAN_A])),
  }),
);

mock.module("../../auth", () => ({ auth: { api: { getSession: mock(() => Promise.resolve(null)) } } }));

const { insightsRoutes } = await import("../insights");
const { orgScopeMiddleware } = await import("../../middleware/orgScope");

/** Membership check passes; the bot lookup finds the one bot. */
const sql = mock((strings: TemplateStringsArray) => {
  const text = strings.join("?");
  if (text.includes("FROM member")) return Promise.resolve([{ "?column?": 1 }]);
  if (text.includes("d.kind = 'bot'")) return Promise.resolve([{ developer_id: BOT_ID }]);
  return Promise.resolve([]);
}) as any;

function buildApp(opts: { botKey?: boolean } = {}) {
  const app = new Hono();
  app.use("/insights/*", async (c, next) => {
    c.set("user" as never, { id: "user-1" } as never);
    c.set("session" as never, { activeOrganizationId: "org-1" } as never);
    if (opts.botKey) {
      c.set(
        "apiKeyBot" as never,
        { keyId: "k1", orgId: "org-1", ownerUserId: "user-1", name: "Oppy", slug: "oppy", developerId: BOT_ID } as never,
      );
    }
    await next();
  });
  app.use("/insights/*", orgScopeMiddleware(sql));
  app.route("/insights", insightsRoutes(sql));
  return app;
}

beforeEach(() => {
  mockTokenSummary.mockClear();
  mockTeamActivity.mockClear();
  mockActivity.mockClear();
});

describe("insights exclude bots by default", () => {
  test("team token usage covers people only", async () => {
    const res = await buildApp().request("/insights/tokens?days=14");
    expect(res.status).toBe(200);
    expect((mockTokenSummary.mock.calls[0] as unknown[])[2]).toEqual([HUMAN_A, HUMAN_B]);
  });

  test("team activity covers people only", async () => {
    const res = await buildApp().request("/insights/team-activity?days=7");
    expect(res.status).toBe(200);
    const devIds = (mockTeamActivity.mock.calls[0] as unknown[]).find(Array.isArray) as string[];
    expect(devIds).toEqual([HUMAN_A, HUMAN_B]);
  });

  test("include_bots=1 opts in", async () => {
    await buildApp().request("/insights/tokens?days=14&include_bots=1");
    expect((mockTokenSummary.mock.calls[0] as unknown[])[2]).toEqual([HUMAN_A, HUMAN_B, BOT_ID]);
  });

  test("a bot key sees bots (it must see its own data)", async () => {
    await buildApp({ botKey: true }).request("/insights/tokens?days=14");
    expect((mockTokenSummary.mock.calls[0] as unknown[])[2]).toEqual([HUMAN_A, HUMAN_B, BOT_ID]);
  });

  test("the owner cannot read a bot's numbers as their own per-developer slice", async () => {
    const res = await buildApp().request(`/insights/activity?developerId=${encodeURIComponent(BOT_ID)}`);
    expect(res.status).toBe(403);
    expect(mockActivity).not.toHaveBeenCalled();
  });
});
