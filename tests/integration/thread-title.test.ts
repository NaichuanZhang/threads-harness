/**
 * Integration Test: automatic thread titles
 *
 * Covers src/shared/thread-title.ts — which threads are eligible, that a thread
 * is renamed at most once, and that a human's name always wins. The model is
 * injected; nothing here touches the network or Discord.
 */

import { resetAppConfigCache } from "../../src/shared/config.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getChannelConfig, initDb, setChannelConfig } from "../../src/db/index.js";
import {
  AUTO_TITLE_SETTING,
  TITLE_MAX_CHARS,
  TITLE_MAX_RETRIES,
  cleanTitle,
  createTitler,
  isDateName,
  markThreadForTitle,
  maybeTitleThread,
} from "../../src/shared/thread-title.js";
import { askClaude } from "../../src/providers/claude/ask.js";

const NAME = "can you look at why the cron thing keeps dying";
let seq = 0;

function setup(over: Partial<Parameters<typeof markThreadForTitle>[0]> = {}) {
  const id = `title-${process.pid}-${++seq}`;
  const parentId = `${id}-parent`;
  const mark = () =>
    markThreadForTitle({ threadId: id, parentId, guildId: "100000000000000003", name: NAME, ask: NAME, ...over });
  const target = {
    id,
    parentId,
    name: over.name ?? NAME,
    fetch: vi.fn(async (_force?: boolean): Promise<unknown> => undefined),
    setName: vi.fn(async (_name: string, _reason?: string): Promise<unknown> => undefined),
  };
  return { id, parentId, mark, target };
}

beforeAll(() => initDb());
afterEach(() => {
  delete process.env.THREAD_AUTO_TITLE;
  delete process.env.MENTION_ONLY_GUILD_IDS;
});

describe("eligibility", () => {
  it("keeps other settings on the thread row", () => {
    const { id, mark } = setup();
    setChannelConfig(id, { settings: { threadModel: "opus" } });
    expect(mark()).toBe(true);
    expect(getChannelConfig(id)?.settings).toMatchObject({
      threadModel: "opus",
      [AUTO_TITLE_SETTING]: { name: NAME },
    });
  });

  it("does not mark local threads, own or inherited", () => {
    const own = setup();
    setChannelConfig(own.id, { settings: { localModel: true } });
    expect(own.mark()).toBe(false);
    const inherited = setup();
    setChannelConfig(inherited.parentId, { settings: { localModel: true } });
    expect(inherited.mark()).toBe(false);
  });

  it("does not mark date names, mention-only servers, or when switched off", () => {
    expect(setup({ name: "10/1" }).mark()).toBe(false);
    process.env.MENTION_ONLY_GUILD_IDS = "100000000000000003";
    resetAppConfigCache();
    expect(setup().mark()).toBe(false);
    delete process.env.MENTION_ONLY_GUILD_IDS;
    resetAppConfigCache();
    process.env.THREAD_AUTO_TITLE = "0";
    expect(setup().mark()).toBe(false);
  });

  it("recognises date names only when the date is the whole name", () => {
    for (const n of ["10/1", "2026-12-23", "12/23/2026", "Dec 23", "December 23, 2026", "23 Dec", "12月23日"]) {
      expect(isDateName(n), n).toBe(true);
    }
    for (const n of ["10/1 trip planning", "fix cron", "may I ask", "2026 goals", "decide 5"]) {
      expect(isDateName(n), n).toBe(false);
    }
  });
});

describe("maybeTitleThread", () => {
  it("renames once and never again", async () => {
    const { id, mark, target } = setup();
    mark();
    const titler = vi.fn(async () => "Cron job crash fix");
    expect(await maybeTitleThread(target, "", titler)).toBe("none");
    expect(await maybeTitleThread(target, "Found it", titler)).toBe("renamed");
    expect(await maybeTitleThread(target, "More", titler)).toBe("none");
    expect(titler).toHaveBeenCalledExactlyOnceWith(NAME, "Found it");
    expect(target.setName).toHaveBeenCalledExactlyOnceWith("Cron job crash fix", expect.any(String));
    expect(getChannelConfig(id)?.settings).not.toHaveProperty(AUTO_TITLE_SETTING);
  });

  it("ignores threads that were never marked", async () => {
    const { target } = setup();
    const titler = vi.fn(async () => "x");
    expect(await maybeTitleThread(target, "hi", titler)).toBe("none");
    expect(titler).not.toHaveBeenCalled();
  });

  it("leaves a thread a human already renamed", async () => {
    const { mark, target } = setup();
    mark();
    target.name = "My name";
    const titler = vi.fn(async () => "x");
    expect(await maybeTitleThread(target, "hi", titler)).toBe("skipped");
    expect(titler).not.toHaveBeenCalled();
  });

  it("leaves a thread renamed while the model was answering", async () => {
    const { mark, target } = setup();
    mark();
    target.fetch.mockImplementation(async () => {
      target.name = "My name";
    });
    expect(await maybeTitleThread(target, "hi", async () => "Other")).toBe("skipped");
    expect(target.fetch).toHaveBeenCalledWith(true);
    expect(target.setName).not.toHaveBeenCalled();
  });

  it("sends nothing out if the thread went local after creation", async () => {
    const { id, mark, target } = setup();
    mark();
    setChannelConfig(id, { settings: { ...getChannelConfig(id)?.settings, localModel: true } });
    const titler = vi.fn(async () => "x");
    expect(await maybeTitleThread(target, "hi", titler)).toBe("skipped");
    expect(titler).not.toHaveBeenCalled();
  });

  it("keeps the name and does not retry when the model or Discord fails", async () => {
    const a = setup();
    a.mark();
    expect(await maybeTitleThread(a.target, "hi", async () => { throw new Error("timeout"); })).toBe("failed");
    expect(await maybeTitleThread(a.target, "hi", async () => "Later")).toBe("none");
    expect(a.target.setName).not.toHaveBeenCalled();

    const b = setup();
    b.mark();
    b.target.setName.mockRejectedValue(new Error("Missing Permissions"));
    expect(await maybeTitleThread(b.target, "hi", async () => "Title")).toBe("failed");
  });
});

describe("title text", () => {
  it("strips wrapping, newlines and mentions, and caps the length", () => {
    expect(cleanTitle('"Cron job\n crash fix."')).toBe("Cron job crash fix");
    expect(cleanTitle("Ask <@123> about it")).toBe("Ask about it");
    expect(cleanTitle("「线程自动改名」")).toBe("线程自动改名");
    expect(cleanTitle(' "" ')).toBe("");
    expect([...cleanTitle("a".repeat(200))]).toHaveLength(TITLE_MAX_CHARS);
  });

  it("forces the title tool and rejects a reply without it", async () => {
    const create = vi.fn(async () => ({ content: [{ type: "tool_use", input: { title: "Cron fix" } }] }));
    const titler = createTitler({ ask: (question) => askClaude(question, { messages: { create } } as never) }, () => "judge");
    expect(await titler("ask", "reply")).toBe("Cron fix");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ model: "judge", tool_choice: { type: "tool", name: "title" } }),
      expect.objectContaining({ maxRetries: TITLE_MAX_RETRIES }),
    );
    const empty = { messages: { create: async () => ({ content: [] }) } } as never;
    const bad = createTitler({ ask: (question) => askClaude(question, empty) }, () => "judge");
    await expect(bad("a", "b")).rejects.toThrow("no tool call");
  });
});
