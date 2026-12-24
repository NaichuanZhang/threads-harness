// The history tools show a session its own server, or its own DM. Read through
// the MCP server a session is given.
import { beforeAll, describe, expect, it, vi } from "vitest";

const OPERATOR = "100000000000000001";
const GUEST = "100000000000000002";
vi.stubEnv("OPERATOR_USER_ID", OPERATOR);
vi.stubEnv("ALLOWED_USER_IDS", GUEST);

const { addMessage, createSession, deleteSession, initDb } = await import("../../src/db/index.js");
const { createBridgeMcpServer } = await import("../../src/sdk/bridge.js");

/** The channels a session can live in, as the session describes them to the bridge. */
const HOME = { channelId: "scope-home-thread", guildId: "scope-home" };
const AWAY = { channelId: "scope-away-thread", guildId: "scope-away" };
const OPERATOR_DM = { channelId: "scope-dm-operator", guildId: null, dmUserId: OPERATOR };
const GUEST_DM = { channelId: "scope-dm-guest", guildId: null, dmUserId: GUEST };

/** One line said in each place; the archived one belongs to a session that is gone. */
const SAID = {
  home: "said at home",
  homeArchived: "said at home, archived",
  away: "said away",
  awayArchived: "said away, archived",
  operatorDm: "said in the operator's DM",
  guestDm: "said in the guest's DM",
  guestDmArchived: "said in the guest's DM, archived",
} as const;

function say(content: string, session: { discordKey: string; guildId?: string; channelId: string; userId: string }, archived = false) {
  const id = `scope:${content}`;
  createSession({ id, ...session });
  addMessage({ sessionId: id, role: "user", content });
  if (archived) deleteSession(id);
}

async function ask(session: object, tool: string, args: object = {}): Promise<string> {
  const server = createBridgeMcpServer(session as never);
  const result = await (server.instance as any)._registeredTools[tool].handler(args, {});
  return result.content[0].text;
}

/** Which of the lines above a session gets back. */
async function sees(session: object, args: object = {}): Promise<string[]> {
  const { messages } = JSON.parse(await ask(session, "get_conversation_history", { limit: 500, ...args })) as { messages: Array<{ content: string }> };
  const got = new Set(messages.map((m) => m.content));
  return Object.entries(SAID).filter(([, line]) => got.has(line)).map(([name]) => name);
}

beforeAll(() => {
  initDb();
  const thread = (guildId: string, id: string) => ({ discordKey: `thread:${id}`, guildId, channelId: `${guildId}-channel`, userId: GUEST });
  const dm = (userId: string, channelId: string) => ({ discordKey: `dm:${userId}`, channelId, userId });
  say(SAID.homeArchived, thread("scope-home", "scope-home-old"), true);
  say(SAID.home, thread("scope-home", "scope-home-other"));
  say(SAID.awayArchived, thread("scope-away", "scope-away-old"), true);
  say(SAID.away, thread("scope-away", "scope-away-thread"));
  say(SAID.guestDmArchived, dm(GUEST, "scope-dm-guest"), true);
  say(SAID.guestDm, dm(GUEST, "scope-dm-guest"));
  say(SAID.operatorDm, dm(OPERATOR, "scope-dm-operator"));
});

describe("get_conversation_history", () => {
  it("in a server shows that server, archived sessions included", async () => {
    expect(await sees(HOME)).toEqual(["home", "homeArchived"]);
    expect(await sees(AWAY)).toEqual(["away", "awayArchived"]);
  });

  it("in a DM shows that DM, for the operator too", async () => {
    expect(await sees(GUEST_DM)).toEqual(["guestDm", "guestDmArchived"]);
    expect(await sees(OPERATOR_DM)).toEqual(["operatorDm"]);
  });

  it("shows a session that does not know where it is nothing but its own channel", async () => {
    expect(await sees({ channelId: "scope-away-thread" })).toEqual(["away"]);
    expect(await sees({ channelId: "scope-nowhere" })).toEqual([]);
  });

  it("shows everything only when the operator's own DM asks for it", async () => {
    expect(await sees(OPERATOR_DM, { scope: "all" })).toEqual(Object.keys(SAID));
  });

  it("refuses scope all anywhere else, and says why", async () => {
    // The operator speaking in a server, or a job run in their name in someone
    // else's DM: the answer would be read by other people.
    const inServer = { ...HOME, getUserId: () => OPERATOR };
    const inGuestDm = { ...GUEST_DM, getUserId: () => OPERATOR };
    for (const session of [HOME, inServer, GUEST_DM, inGuestDm, { channelId: "scope-nowhere" }]) {
      for (const tool of ["get_conversation_history", "get_conversation_stats"]) {
        const text = await ask(session, tool, { scope: "all" });
        expect(JSON.parse(text).error, tool).toMatch(/operator.*direct message/i);
        for (const line of Object.values(SAID)) expect(text).not.toContain(line);
      }
    }
  });

  it("says which scope an answer covers", async () => {
    expect(JSON.parse(await ask(HOME, "get_conversation_history")).scope).toBe("this server");
    expect(JSON.parse(await ask(GUEST_DM, "get_conversation_history")).scope).toBe("this conversation");
    expect(JSON.parse(await ask(OPERATOR_DM, "get_conversation_history", { scope: "all" })).scope).toBe("all");
  });
});

describe("get_conversation_stats", () => {
  it("counts only what the session may read", async () => {
    expect(JSON.parse(await ask(HOME, "get_conversation_stats"))).toMatchObject({
      totalSessions: 2, activeSessions: 1, totalMessages: 2, totalUserMessages: 2, totalAssistantMessages: 0, uniqueUsers: 1,
    });
    expect(JSON.parse(await ask(OPERATOR_DM, "get_conversation_stats"))).toMatchObject({ totalMessages: 1, uniqueUsers: 1 });
  });

  it("counts everything for the operator on request", async () => {
    const stats = JSON.parse(await ask(OPERATOR_DM, "get_conversation_stats", { scope: "all" }));
    expect(stats.totalMessages).toBeGreaterThanOrEqual(Object.keys(SAID).length);
  });
});
