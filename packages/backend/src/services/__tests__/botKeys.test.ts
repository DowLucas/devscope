import { describe, expect, mock, test } from "bun:test";
import { dbStubs, developerLinkStubs } from "../../__test_helpers__/mockStubs";

mock.module("../../db", () => dbStubs());
mock.module("../../services/developerLink", () =>
  developerLinkStubs({ getAllDeveloperIdsForUser: mock(() => Promise.resolve(["human-1"])) }),
);

const { botSlug, claimBotSlugAndInsert, computeBotDeveloperId, getOrgDeveloperIdsByKind, isBotDeveloperId } = await import("../botKeys");
const { getSelfDevIds, getViewerDevIds, getOwnOrgDevIds } = await import("../visibility");

const BOT_ID = computeBotDeveloperId("org-1", "oppy");

function ctx(vars: Record<string, unknown>) {
  return { get: (k: never) => vars[k as unknown as string] };
}

/** Owned-bot lookup returns the bot; everything else is empty. */
const sql = mock((strings: TemplateStringsArray) => {
  const text = strings.join("?");
  if (text.includes("FROM bot_api_keys")) return Promise.resolve([{ developer_id: BOT_ID }]);
  return Promise.resolve([]);
}) as any;

const BOT = { keyId: "k1", orgId: "org-1", ownerUserId: "user-1", name: "Oppy", slug: "oppy", developerId: BOT_ID };

describe("bot identity", () => {
  test("slugs are stable and keyed on org + slug, never on an email", () => {
    expect(botSlug("Oppy")).toBe("oppy");
    expect(botSlug("  Oppy (nightly) ")).toBe("oppy-nightly");
    expect(botSlug("Öppy")).toBe("oppy");
    expect(botSlug("!!!")).toBe("");
    expect(BOT_ID).toBe("bot:org-1:oppy");
    expect(isBotDeveloperId(BOT_ID)).toBe(true);
    expect(isBotDeveloperId("a".repeat(64))).toBe(false);
  });

  test("org developers split by kind", async () => {
    const byKind = mock(() =>
      Promise.resolve([
        { developer_id: "human-1", kind: "human" },
        { developer_id: BOT_ID, kind: "bot" },
        { developer_id: "legacy", kind: "human" },
      ]),
    ) as any;
    expect(await getOrgDeveloperIdsByKind(byKind, "org-1")).toEqual({
      all: ["human-1", BOT_ID, "legacy"],
      humans: ["human-1", "legacy"],
      bots: [BOT_ID],
    });
  });
});

describe("self vs viewer ids", () => {
  const owner = ctx({ user: { id: "user-1" }, orgId: "org-1", orgDeveloperIds: ["human-1"], orgAllDeveloperIds: ["human-1", BOT_ID] });
  const botRequest = ctx({
    user: { id: "user-1" },
    apiKeyBot: BOT,
    orgId: "org-1",
    orgDeveloperIds: ["human-1", BOT_ID],
    orgAllDeveloperIds: ["human-1", BOT_ID],
  });

  test("a person's own ids never include their bots", async () => {
    expect(await getSelfDevIds(sql, owner)).toEqual(["human-1"]);
    expect(await getOwnOrgDevIds(sql, owner)).toEqual(["human-1"]);
  });

  test("the owner sees their bots' sessions in full", async () => {
    expect(await getViewerDevIds(sql, owner)).toEqual(["human-1", BOT_ID]);
  });

  test("a bot key is only ever the bot, never its owner", async () => {
    expect(await getSelfDevIds(sql, botRequest)).toEqual([BOT_ID]);
    expect(await getViewerDevIds(sql, botRequest)).toEqual([BOT_ID]);
    expect(await getOwnOrgDevIds(sql, botRequest)).toEqual([BOT_ID]);
  });
});

describe("claiming a bot name", () => {
  /** A transaction whose slug lookup returns `holder`; records whether it inserted and locked. */
  function txSql(holder: string | null) {
    const seen: string[] = [];
    const tx = mock((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      seen.push(text);
      if (text.includes("SELECT owner_user_id")) return Promise.resolve(holder ? [{ owner_user_id: holder }] : []);
      return Promise.resolve([]);
    });
    const sql = { begin: (fn: (t: unknown) => Promise<unknown>) => fn(tx) } as any;
    return { sql, seen };
  }

  test("a free name is claimed under the per-(org, slug) lock", async () => {
    const { sql, seen } = txSql(null);
    expect(await claimBotSlugAndInsert(sql, BOT)).toBe("ok");
    expect(seen[0]).toContain("pg_advisory_xact_lock");
    expect(seen.some((q) => q.includes("INSERT INTO bot_api_keys"))).toBe(true);
  });

  test("the owner can add keys to their own bot (rotation)", async () => {
    const { sql } = txSql("user-1");
    expect(await claimBotSlugAndInsert(sql, BOT)).toBe("ok");
  });

  test("another member's bot name is refused without inserting", async () => {
    const { sql, seen } = txSql("user-2");
    expect(await claimBotSlugAndInsert(sql, BOT)).toBe("taken");
    expect(seen.some((q) => q.includes("INSERT INTO bot_api_keys"))).toBe(false);
  });
});
