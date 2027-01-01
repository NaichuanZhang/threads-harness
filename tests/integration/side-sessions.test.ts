// What is kept about side questions, and where they must not show up.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveSession } from "../../src/agent/sessions.js";
import { addMessage, deleteSession, getChannelConfig, getDb, getRecentMessages, initDb, setChannelConfig } from "../../src/db/index.js";
import {
  addSideMessage,
  forgetSideSession,
  forgetSideSessionsUnder,
  pruneSideSessions,
  saveSideSession,
  sideSessionOf,
  type SideSession,
} from "../../src/db/side-sessions.js";
import { frameSideQuestion, sourceHere, sourceOf } from "../../src/sdk/btw-source.js";
import { keepSideCost } from "../../src/sdk/conversation-store.js";
import { spentUsd } from "../../src/sdk/conversations.js";
import { buildHandover } from "../../src/sdk/handover.js";

const THREAD = "100000000000000031";
const CHANNEL = "100000000000000030";
const one = (id: string, change: Partial<SideSession> = {}): SideSession => ({
  id, channelId: THREAD, parentId: CHANNEL, sdkSessionId: `copy-${id}`, provider: "claude", server: null,
  model: "claude-opus-5-5", instructionsHash: "hash", profile: null, costUsd: 0, ...change,
});

beforeAll(() => initDb());
beforeEach(() => {
  for (const table of ["side_sessions", "messages", "sessions", "message_history", "channel_configs"]) getDb().exec(`DELETE FROM ${table}`);
});

describe("side sessions", () => {
  it("are found by any of their messages, with what was kept last", () => {
    saveSideSession(one("a", { sdkSessionId: null }));
    addSideMessage("m1", "a");
    addSideMessage("m2", "a");
    saveSideSession(one("a", { costUsd: 0.5 }));
    expect(sideSessionOf("m1")).toEqual(one("a", { costUsd: 0.5 }));
    expect(sideSessionOf("m2")?.id).toBe("a");
    expect(sideSessionOf("other")).toBeUndefined();
  });

  it("take over a message that was brought back by a restart", () => {
    for (const id of ["a", "b"]) {
      saveSideSession(one(id));
      addSideMessage("m1", id);
    }
    expect(sideSessionOf("m1")?.id).toBe("b");
  });

  it("go with their messages, and get no new ones afterwards", () => {
    saveSideSession(one("a"));
    addSideMessage("m1", "a");
    forgetSideSession("a");
    addSideMessage("m2", "a");
    expect([sideSessionOf("m1"), sideSessionOf("m2")]).toEqual([undefined, undefined]);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM side_messages").get()).toEqual({ n: 0 });
  });

  it("are forgotten with their thread or its channel, and not with another one", () => {
    saveSideSession(one("in-thread"));
    saveSideSession(one("elsewhere", { channelId: "100000000000000032", parentId: null }));
    for (const id of ["in-thread", "elsewhere"]) addSideMessage(`of-${id}`, id);
    forgetSideSessionsUnder(CHANNEL);
    expect(sideSessionOf("of-in-thread")).toBeUndefined();
    expect(sideSessionOf("of-elsewhere")).toBeDefined();
  });

  it("are pruned once nobody has used them for a long time", () => {
    saveSideSession(one("old"));
    saveSideSession(one("new"));
    getDb().prepare("UPDATE side_sessions SET used_at = 1 WHERE id = 'old'").run();
    expect(pruneSideSessions()).toBe(1);
  });
});

describe("what was said on the side", () => {
  const log = (content: string, role: "user" | "assistant", sideSession?: string) =>
    addMessage({ sessionId: resolveSession({ threadId: THREAD, channelId: CHANNEL, userId: "1", isDM: false }).id, role, content, sideSession });

  it("is not handed over to the next agent, and is marked in the history, also once archived", async () => {
    log("build the parser", "user");
    log("what is a token?", "user", "a");
    log("the smallest unit", "assistant", "a");
    log("the parser is done", "assistant");
    const handover = await buildHandover({ channelId: THREAD, settings: undefined, since: 0, until: Date.now() + 1000, window: undefined, hasHistoryTool: true });
    expect(handover?.text).toContain("build the parser");
    expect(handover?.text).not.toContain("token");
    expect(handover?.included).toBe(2);

    deleteSession(resolveSession({ threadId: THREAD, channelId: CHANNEL, userId: "1", isDM: false }).id);
    const archived = getRecentMessages({ scope: "all" });
    expect(archived.filter((m) => m.sideSession === "a").map((m) => m.content).sort()).toEqual(["the smallest unit", "what is a token?"]);
  });

  it("counts for what the thread cost, and not for the conversation's own total", () => {
    setChannelConfig(THREAD, { settings: { sdkSessionId: "s", sdkCostUsd: 2, spentUsd: 3 } });
    keepSideCost({ channelId: THREAD, parentId: CHANNEL }, 0.25);
    const settings = getChannelConfig(THREAD)?.settings;
    expect(spentUsd(settings)).toBe(3.25);
    expect(settings?.sdkCostUsd).toBe(2);
  });
});

describe("what a side question starts from", () => {
  const place = { channelId: THREAD, parentId: CHANNEL };
  const talk = { sdkSessionId: "s", provider: "claude", server: false, model: "claude-opus-5-5", instructionsHash: "h" };

  it("is the conversation of the thread, on the model it has in the cache", () => {
    expect(sourceHere(place)).toBeUndefined();
    setChannelConfig(THREAD, { settings: talk });
    expect(sourceHere(place)).toEqual({ sdkSessionId: "s", provider: "claude", server: null, model: "claude-opus-5-5", instructionsHash: "h", profile: null });
  });

  it("is on the model that was chosen for the thread", () => {
    setChannelConfig(THREAD, { settings: { ...talk, threadModel: "claude-sonnet-5-5", localModel: false, contextTokens: 1000 } });
    expect(sourceHere(place)?.model).toBe("claude-sonnet-5-5");
  });

  it("is nothing once the thread was given to another agent", () => {
    setChannelConfig(THREAD, { settings: { ...talk, threadModel: "codex/default", localModel: false } });
    expect(sourceHere(place)).toBeUndefined();
  });

  it("can be another side question that has a conversation", () => {
    expect(sourceOf(one("a"))?.sdkSessionId).toBe("copy-a");
    expect(sourceOf(one("a", { sdkSessionId: null }))).toBeUndefined();
  });

  it("is told about the work that goes on only when there is some", () => {
    expect(frameSideQuestion("[someone]: why?", true)).toContain("still working");
    const idle = frameSideQuestion("[someone]: why?", false);
    expect(idle).not.toContain("still working");
    expect(idle.endsWith("[someone]: why?")).toBe(true);
  });
});
