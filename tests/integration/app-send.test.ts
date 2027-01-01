// What an app can say in its places, and the clicks on its buttons. Discord is a stand-in
// here. With the real parts of the bot: app-chat-end-to-end.test.ts.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT, FakeDiscord, GUILD, refused, type FakeChannel } from "../helpers/fake-discord.js";

vi.mock("../../src/sdk/index.js", () => ({ activeSdkSessions: () => [], isSdkSessionBusy: () => false }));
vi.mock("../../src/sdk/unasked-turn.js", () => ({ submitUnasked: () => {} }));

const { getDb, initDb } = await import("../../src/db/index.js");
const { DATA_DIR } = await import("../../src/shared/paths.js");
const { resetAppConfigCache } = await import("../../src/shared/config.js");
const { AppInterface } = await import("../../src/interface/index.js");
const { appPress, handleAppPress } = await import("../../src/interface/presses.js");

vi.stubEnv("DISCORDCLAW_CONFIG", join(DATA_DIR, "config.json"));
for (const name of ["OPERATOR_USER_ID", "ALLOWED_USER_IDS"]) vi.stubEnv(name, undefined);
vi.stubEnv("ANTHROPIC_API_KEY", "test-key");

const OPERATOR = "100000000000000001", ALLOWED = "100000000000000002", STRANGER = "100000000000000003", OTHER = "100000000000000004";

let discord: FakeDiscord;
let channel: FakeChannel;
let thread: FakeChannel;
let bot: InstanceType<typeof AppInterface>;

let version = 0;
function configure(apps: object): void {
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ discord: { operatorUserId: OPERATOR, allowedUserIds: [ALLOWED] }, apps }) + " ".repeat(++version));
  resetAppConfigCache();
}
const allow = (...places: string[]) => configure({ desk: { needs: ["chat"], places: places.map((id) => `discord:${id}`) }, other: { needs: ["chat"], places: places.map((id) => `discord:${id}`) } });
const connect = () => void (bot = new AppInterface(discord.connect(), discord.poster()));

beforeEach(() => {
  initDb();
  for (const table of ["app_events", "app_messages", "config"]) getDb().exec(`DELETE FROM ${table}`);
  discord = new FakeDiscord();
  channel = discord.channel(ChannelType.GuildText);
  thread = discord.channel(ChannelType.PublicThread, { parentId: channel.id });
  allow(channel.id);
  connect();
});
afterEach(() => {
  bot.stop();
  vi.useRealTimers();
});

async function request(method: string, address: string, body: object = {}, app = "desk"): Promise<{ status: number; body: any }> {
  const [path, query] = address.split("?");
  return bot.routes.handle({ method, path: path.split("/"), query: new URLSearchParams(query), app, body: async () => body }) as never;
}
const put = (id: string, message: object, app?: string) => request("PUT", `messages/${id}`, { place: `discord:${thread.id}`, ...message }, app);
/** The next messages arrive, but Discord's answer does not, or it is a no. */
const lose = (...errors: Error[]) => void (thread.lostReceipts = errors);
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("the previews of links", () => {
  it("can be left out, also later", async () => {
    await put("a", { text: "https://example.com", previews: false, silent: true });
    expect(thread.messageList[0].sent).toMatchObject({ flags: 4 | 4096 });
    await put("a", { text: "https://example.com/2", previews: false });
    await put("a", { text: "https://example.com/2" });
    expect(thread.messageList[0].sent).toMatchObject({ flags: 0 });
    await put("b", { text: "https://example.com" });
    expect(thread.messageList[1].sent).not.toHaveProperty("flags");
  });

  it("are set again when nobody knows what Discord made of the last change", async () => {
    await put("a", { text: "https://example.com" });
    const edit = vi.spyOn(thread.messages, "edit").mockRejectedValueOnce(new Error("no answer"));
    await put("a", { text: "https://example.com", previews: false });
    edit.mockClear();
    await put("a", { text: "https://example.com" });
    expect(edit.mock.calls[0]![1]).toMatchObject({ flags: 0 });
  });

  it("are no change for a message from before there was this", async () => {
    const first = await put("a", { text: "Hi" });
    getDb().exec("UPDATE app_messages SET spec = json_remove(spec, '$.previews')");
    thread.archived = true;
    expect(await put("a", { text: "Hi" })).toEqual(first);
    expect(thread.archived).toBe(true);
  });
});

describe("a message that is there already", () => {
  const old = (by = BOT, text = "Ready?") => {
    const message = thread.write(by, text);
    Object.assign(message, { sent: { content: text } });
    return message;
  };

  it("is the app's from then on, with buttons that reach it", async () => {
    const { id } = old();
    const first = await put("card-1", { adopt: id, text: "Ready? Say so.", previews: false, buttons: [{ id: "yes", label: "Yes" }] });
    expect(first).toEqual({ status: 200, body: { id: "card-1", place: `discord:${thread.id}`, state: "sent", message: id } });
    expect(thread.messageList).toHaveLength(1);
    expect(thread.messageList[0]).toMatchObject({ content: "Ready? Say so.", sent: { flags: 4, embeds: [], components: [{ components: [{ label: "Yes" }] }] } });
    expect(await put("card-1", { adopt: id, text: "Ready? Say so.", previews: false, buttons: [{ id: "yes", label: "Yes" }] })).toEqual(first);
    await put("card-1", { text: "Over." });
    expect(thread.messageList[0]).toMatchObject({ content: "Over.", sent: { components: [] } });
  });

  it("is refused when somebody else wrote it, it is gone, or another app has it", async () => {
    expect((await put("a", { adopt: old(ALLOWED).id, text: "Mine" })).status).toBe(403);
    expect((await put("a", { adopt: "100000000000000098", text: "Mine" })).status).toBe(404);
    const { id } = old();
    await put("a", { adopt: id, text: "Mine" });
    expect(await put("a", { adopt: id, text: "Mine" }, "other")).toMatchObject({ status: 409, body: { error: expect.stringContaining('"desk"') } });
    expect((await put("b", { adopt: id, text: "Mine" })).status).toBe(409);
    expect((await put("a", { adopt: old().id, text: "Mine" })).status).toBe(409);
    expect((await put("c", { adopt: old().id, text: "Mine", thread: "New" })).status).toBe(400);
  });

  it("is tried again when Discord did not say whether it was changed", async () => {
    const { id } = old();
    thread.problem = new Error("no network");
    const edit = put("a", { adopt: id, text: "New" });
    expect((await edit).status).toBe(503);
    thread.problem = undefined;
    expect((await put("a", { adopt: id, text: "New" })).status).toBe(200);
    expect(thread.messageList[0].content).toBe("New");
  });
});

describe("a message", () => {
  it("is posted once, however often the app says it, and changed when it says something else", async () => {
    const first = await put("quote-17", { text: "Ready." });
    const [message] = thread.messageList;
    expect(first).toEqual({ status: 200, body: { id: "quote-17", place: `discord:${thread.id}`, state: "sent", message: message.id } });
    expect(await put("quote-17", { text: "Ready." })).toEqual(first);
    expect((await put("quote-17", { text: "Sent." })).body.message).toBe(message.id);
    expect(thread.said).toEqual(["Sent."]);
    expect(await request("GET", "messages/quote-17")).toEqual(first);
    // Of another app it is another one.
    await put("quote-17", { text: "Mine." }, "other");
    expect(thread.said).toEqual(["Sent.", "Mine."]);
  });

  it("said twice at the same time is one", async () => {
    const [a, b] = await Promise.all([put("a", { text: "Hello" }), put("a", { text: "Hello" })]);
    expect(a).toEqual(b);
    expect(thread.said).toEqual(["Hello"]);
  });

  it("notifies whom it says, and nobody because of a name in the text", async () => {
    await put("a", { text: `Hello <@${STRANGER}>`, mention: [OPERATOR], silent: true, replyTo: "100000000000000099" });
    expect(thread.messageList[0].sent).toMatchObject({
      content: `<@${OPERATOR}> Hello <@${STRANGER}>`, allowedMentions: { users: [OPERATOR], repliedUser: false }, flags: 4096, reply: { messageReference: "100000000000000099" },
    });
    await put("b", { text: `Hello <@${OPERATOR}>`, mention: [OPERATOR] });
    expect(thread.messageList[1].sent).toMatchObject({ content: `Hello <@${OPERATOR}>`, allowedMentions: { users: [OPERATOR] } });
  });

  it("brings files", async () => {
    const file = join(DATA_DIR, "plan.txt");
    writeFileSync(file, "a plan");
    await put("a", { files: [file] });
    expect(thread.messageList[0].sent).toMatchObject({ content: "", files: [{ name: "plan.txt", attachment: Buffer.from("a plan") }] });
    for (const bad of ["/nowhere/plan.txt", DATA_DIR, "/dev/null"]) {
      expect(await put("b", { files: [bad] })).toMatchObject({ status: 400, body: { error: expect.stringContaining(`cannot send ${bad}`) } });
      expect((await request("GET", "messages/b")).status).toBe(404);
    }
  });

  it("can open a thread, once, also when the thread fails at first", async () => {
    const there = { place: `discord:${channel.id}`, text: "A new order.", thread: "Order 5" };
    const { body } = await put("a", there);
    expect(body.thread).toBe(`discord:${body.message}`);
    expect(discord.channels.get(body.message)?.parentId).toBe(channel.id);
    expect((await put("a", there)).body).toEqual(body);

    vi.spyOn(channel.threads, "create").mockRejectedValueOnce(new Error("fetch failed"));
    expect(await put("b", there)).toMatchObject({ status: 503, body: { state: "sent", error: expect.stringContaining("not its thread") } });
    const again = await put("b", there);
    expect(again.body.thread).toBe(`discord:${again.body.message}`);
    expect(channel.said).toEqual(["A new order.", "A new order."]);
  });

  it("is a post in a forum, which can be changed like any other", async () => {
    const forum = discord.channel(ChannelType.GuildForum);
    allow(forum.id);
    const there = { place: `discord:${forum.id}`, text: "A new order." };
    expect((await put("a", there)).status).toBe(400);
    const { body } = await put("a", { ...there, thread: "Order 5" });
    const post = discord.channels.get(body.message)!;
    expect(body.thread).toBe(`discord:${post.id}`);
    await put("a", { ...there, thread: "Order 5", text: "Done." });
    expect(post.said).toEqual(["Done."]);
  });

  it("whose receipt is lost can be sent again within two minutes, and later nobody guesses", async () => {
    vi.useFakeTimers({ now: Date.UTC(2030, 0, 1), toFake: ["Date"] });
    const lost = () => Array.from({ length: 3 }, () => Object.assign(new Error("bad gateway"), { status: 502 }));
    lose(...lost());
    expect(await put("a", { text: "Pay" })).toMatchObject({ status: 503, body: { state: "unsure", error: expect.stringContaining("within two minutes") } });
    expect((await request("GET", "messages/a")).body.state).toBe("unsure");
    expect(await put("a", { text: "Pay" })).toMatchObject({ status: 200, body: { state: "sent", message: thread.messageList[0].id } });

    lose(...lost());
    expect((await put("b", { text: "Pay" })).body.state).toBe("unsure");
    expect((await put("b", { text: "Do not pay" })).body.state).toBe("unsure");
    vi.setSystemTime(Date.UTC(2030, 0, 1, 0, 3));
    expect(await put("b", { text: "Pay" })).toMatchObject({ status: 503, body: { state: "unsure", error: expect.stringContaining("another id") } });
    expect(thread.said).toEqual(["Pay", "Pay"]);
  });

  it("whose receipt is lost once is there, and the app hears nothing of it", async () => {
    lose(new Error("The operation was aborted"));
    expect((await put("a", { text: "Pay" })).body.state).toBe("sent");
    expect(thread.said).toEqual(["Pay"]);
  });

  it("whose receipt is lost is not taken for refused when Discord refuses the next try", async () => {
    vi.useFakeTimers({ now: Date.UTC(2030, 0, 1), toFake: ["Date"] });
    lose(new Error("aborted"), refused(403, 50013));
    expect((await put("a", { text: "Pay" })).body.state).toBe("unsure");
    lose(refused(403, 50013)); // and when the app repeats it
    expect((await put("a", { text: "Pay" })).body.state).toBe("unsure");
    vi.setSystemTime(Date.UTC(2030, 0, 1, 0, 5));
    expect((await put("a", { text: "Pay" })).status).toBe(503);
    expect(thread.said).toEqual(["Pay"]);
  });

  it("whose receipt is lost for good is known all the same once Discord reports it", async () => {
    lose(...Array.from({ length: 3 }, () => new Error("aborted")));
    await put("a", { text: "Pay" });
    const [{ id, sent }] = thread.messageList;
    discord.client!.emit("raw", { t: "MESSAGE_CREATE", d: { id, channel_id: thread.id, guild_id: GUILD, type: 0, content: "Pay", nonce: sent!.nonce, author: { id: BOT } } });
    expect((await request("GET", "messages/a")).body).toMatchObject({ state: "sent", message: id });
  });

  it("in a forum is never sent twice, and is known once Discord reports the post", async () => {
    const forum = discord.channel(ChannelType.GuildForum);
    allow(forum.id);
    const create = vi.spyOn(forum.threads, "create");
    const order = { place: `discord:${forum.id}`, text: "A new order.", thread: "Order 5" };
    create.mockRejectedValueOnce(Object.assign(new Error("bad gateway"), { status: 502 }));
    expect(await put("a", order)).toMatchObject({ status: 503, body: { state: "unsure", error: expect.stringContaining("another id") } });
    expect((await put("a", order)).body.state).toBe("unsure");
    expect(create).toHaveBeenCalledTimes(1);

    const post = discord.channel(ChannelType.PublicThread, { parentId: forum.id });
    (discord.client!.channels as { cache: Map<string, unknown> }).cache.set(post.id, post);
    const { cursor } = (await request("GET", "events")).body;
    discord.client!.emit("raw", { t: "MESSAGE_CREATE", d: { id: post.id, channel_id: post.id, guild_id: GUILD, type: 0, content: "A new order.", author: { id: BOT } } });
    await settled();
    expect((await request("GET", "messages/a")).body).toMatchObject({ state: "sent", message: post.id, thread: `discord:${post.id}` });
    expect((await request("GET", `events?after=${cursor}`)).body.events[0].message.sentBy).toEqual({ app: "desk", id: "a" });
  });

  it("that was on its way when the bot died is not sent twice either", async () => {
    let arrived = () => {};
    const send = thread.send;
    thread.send = async (payload) => {
      await send(payload);
      arrived();
      return new Promise(() => {});
    };
    void put("a", { text: "Pay" });
    await new Promise<void>((resolve) => (arrived = resolve));
    bot.stop();
    thread.send = send;
    connect();
    expect((await put("a", { text: "Pay" })).body.state).toBe("sent");
    expect(thread.said).toEqual(["Pay"]);
  });

  it("that Discord refuses has failed, and can be sent again", async () => {
    thread.problem = undefined;
    vi.spyOn(thread, "send").mockRejectedValueOnce(refused(403, 50013));
    expect(await put("a", { text: "Hello" })).toMatchObject({ status: 502, body: { state: "failed", error: "the bot does not have the permission for this there" } });
    expect((await request("GET", "messages/a")).body).toMatchObject({ state: "failed", message: null });
    expect((await put("a", { text: "Hello there" })).body.state).toBe("sent");
    expect(thread.said).toEqual(["Hello there"]);
  });

  it("that Discord may or may not have changed is changed again, whatever it is to say", async () => {
    await put("a", { text: "Pay 100" });
    const edit = vi.spyOn(thread.messages, "edit").mockRejectedValueOnce(new Error("aborted"));
    expect(await put("a", { text: "Pay 200" })).toMatchObject({ status: 503, body: { state: "sent" } });
    await put("a", { text: "Pay 100" });
    expect(edit).toHaveBeenCalledTimes(2);
    edit.mockRejectedValueOnce(refused(403, 50013));
    expect(await put("a", { text: "Pay 300" })).toMatchObject({ status: 502, body: { state: "sent", error: expect.stringContaining("was not changed") } });
    expect((await put("a", { text: "Pay 100" })).status).toBe(200);
    expect(edit).toHaveBeenCalledTimes(3);
  });

  it("can be changed in a thread that nobody has used for days", async () => {
    await put("a", { text: "Open" });
    thread.archived = true;
    expect((await put("a", { text: "Paid" })).status).toBe(200);
    expect([thread.said, thread.archived]).toEqual([["Paid"], false]);
  });

  it("that somebody is seen to delete is gone, and so is all in a post, but not the message a thread was opened on", async () => {
    const forum = discord.channel(ChannelType.GuildForum);
    allow(forum.id, channel.id);
    await put("a", { text: "Hello" });
    const post = (await put("b", { place: `discord:${forum.id}`, text: "Order", thread: "Order" })).body.message;
    const opener = (await put("c", { place: `discord:${channel.id}`, text: "Order", thread: "Order" })).body.message;
    discord.client!.emit("raw", { t: "MESSAGE_DELETE", d: { id: thread.messageList[0].id, channel_id: thread.id } });
    for (const id of [post, opener]) discord.client!.emit("raw", { t: "THREAD_DELETE", d: { id } });
    await settled();
    const states = await Promise.all(["a", "b", "c"].map(async (id) => (await request("GET", `messages/${id}`)).body.state));
    expect(states).toEqual(["deleted", "deleted", "sent"]);
    expect(await put("a", { text: "Hello" })).toMatchObject({ status: 410, body: { state: "deleted" } });
  });

  it("is remembered for ninety days after its last change", async () => {
    vi.useFakeTimers({ now: Date.UTC(2030, 0, 1), toFake: ["Date"] });
    await put("a", { text: "Hello" });
    const after = async (days: number) => {
      vi.setSystemTime(Date.UTC(2030, 0, 1 + days));
      bot.prune();
      return (await request("GET", "messages/a")).status;
    };
    expect([await after(89), await after(91)]).toEqual([200, 404]);
  });

  it("that somebody deleted does not come back", async () => {
    await put("a", { text: "Hello" });
    thread.messageList.length = 0;
    expect(await put("a", { text: "Hello!" })).toMatchObject({ status: 410 });
    expect(await put("a", { text: "Hello" })).toMatchObject({ status: 410, body: { error: expect.stringContaining("somebody deleted") } });
    expect(thread.said).toEqual([]);
  });

  it.each([
    ["files", 409, { files: ["/dev/null"] }],
    ["thread", 409, { thread: "Order" }],
    ["place", 409, { place: "CHANNEL" }],
    ["replyTo", 409, { replyTo: "100000000000000099" }],
  ])("keeps its %s", async (field, status, change) => {
    await put("a", { text: "Hello" });
    const reply = await put("a", { text: "Hello", ...change, ...("place" in change ? { place: `discord:${channel.id}` } : {}) });
    expect(reply).toMatchObject({ status, body: { error: expect.stringContaining(`"${field}" cannot change`) } });
  });

  const yes = { id: "yes", label: "Yes" };
  it.each([
    ["nothing in it", { text: " " }, /nothing to send/],
    ["too long a text", { text: "x".repeat(2001) }, /over 2000/],
    ["a text that is too long with its mention", { text: "x".repeat(1990), mention: [OPERATOR] }, /together with the people/],
    ["a field nobody knows", { text: "a", txet: "b" }, /txet/],
    ["six rows", { text: "a", buttons: Array.from({ length: 21 }, (_, i) => ({ ...yes, id: `b${i}` })), menus: [{ id: "m", options: [yes] }] }, /5 rows/],
    ["two buttons with one id", { text: "a", buttons: [yes, yes] }, /same id/],
    ["a relative path", { files: ["plan.txt"] }, /full path/],
    ["a thread in a thread", { text: "a", thread: "b" }, /only be opened in a channel/],
  ])("with %s is refused before Discord hears of it", async (_what, message, error) => {
    expect(await put("a", message)).toMatchObject({ status: 400, body: { error: expect.stringMatching(error) } });
    expect(thread.messageList).toEqual([]);
  });

  it("goes nowhere the app is not allowed", async () => {
    const elsewhere = discord.channel(ChannelType.GuildText);
    expect((await put("a", { text: "Hello", place: `discord:${elsewhere.id}` })).status).toBe(403);
    expect((await put("a", { text: "Hello" }, "stranger")).status).toBe(403);
    expect((await put("a b", { text: "Hello" })).status).toBe(400);
  });

  it("says in the events whose it is", async () => {
    const { cursor } = (await request("GET", "events")).body;
    const raw = (id: string, nonce?: string) => ({ t: "MESSAGE_CREATE", d: { id, channel_id: thread.id, guild_id: GUILD, type: 0, content: "x", author: { id: BOT, username: "bot", bot: true }, ...(nonce ? { nonce } : {}) } });
    const send = thread.send;
    // Discord tells of a message before it answers whoever sent it.
    thread.send = async (payload) => {
      discord.client!.emit("raw", raw("100000000000000050", (payload as { nonce: string }).nonce));
      await settled();
      return send(payload);
    };
    const { message } = (await put("a", { text: "Hello" })).body;
    discord.client!.emit("raw", raw(message));
    discord.client!.emit("raw", raw("100000000000000051"));
    await settled();
    const { events } = (await request("GET", `events?after=${cursor}`)).body;
    expect(events.map((event: any) => event.message.sentBy)).toEqual([{ app: "desk", id: "a" }, { app: "desk", id: "a" }, undefined]);
    expect((await request("GET", `places/discord:${thread.id}/messages`)).body.messages[0].sentBy).toEqual({ app: "desk", id: "a" });
  });
});

describe("a sign", () => {
  const reactions = (message: string, emoji: string) => `places/discord:${thread.id}/messages/${message}/reactions/${emoji}`;

  it("is a reaction of the bot, added or removed", async () => {
    const { id } = thread.write(STRANGER, "Hello");
    expect(await request("PUT", reactions(id, "👀"))).toEqual({ status: 200, body: {} });
    expect((await request("DELETE", reactions(id, "party:100000000000000077"))).status).toBe(200);
    expect(discord.restCalls).toEqual([
      `PUT /channels/${thread.id}/messages/${id}/reactions/%F0%9F%91%80/@me`, `DELETE /channels/${thread.id}/messages/${id}/reactions/party%3A100000000000000077/@me`,
    ]);
    vi.spyOn(discord.client!.rest as { put: () => Promise<void> }, "put").mockRejectedValueOnce(refused(403, 50013)).mockRejectedValueOnce(new Error("fetch failed"));
    expect((await request("PUT", reactions(id, "👀"))).status).toBe(502);
    expect((await request("PUT", reactions(id, "👀"))).status).toBe(503);
  });

  it.each([["..", "100000000000000050"], ["👀", "pins"]])("%j on %s is refused", async (emoji, message) => {
    expect((await request("PUT", reactions(message, emoji))).status).toBe(400);
    expect(discord.restCalls).toEqual([]);
  });

  it("is that somebody types", async () => {
    thread.sendTyping = vi.fn(async () => {});
    expect((await request("POST", `places/discord:${thread.id}/typing`)).status).toBe(200);
    expect(thread.sendTyping).toHaveBeenCalled();
    const elsewhere = discord.channel(ChannelType.GuildText);
    expect((await request("POST", `places/discord:${elsewhere.id}/typing`)).status).toBe(403);
  });
});

describe("a click", () => {
  const buttons = [{ id: "yes", label: "Send it", color: "green" }, { id: "no", label: "Not now" }, { id: "change", label: "Change it", ask: "What should be different?" }];
  const menus = [{ id: "size", label: "Size", options: [{ id: "s", label: "Small" }, { id: "l", label: "Large", hint: "Costs more" }], many: true }];
  let cursor = "";
  const events = async (app?: string) => (await request("GET", `events?after=${cursor}`, {}, app)).body.events;

  beforeEach(async () => {
    cursor = (await request("GET", "events")).body.cursor;
    await put("quote-17", { text: "Send it?", buttons, menus });
  });

  let presses = 0;
  /** Somebody uses a button or menu, or sends the text box off. */
  async function press(control: string, { user = OPERATOR, picked, typed, message = thread.messageList[0], acknowledge = async () => {} }: { user?: string; picked?: string[]; typed?: string; message?: { id: string; sent?: any }; acknowledge?: () => Promise<void> } = {}) {
    const customId = message.sent.components.flatMap((row: any) => row.components).find((one: any) => one.custom_id.endsWith(`:${control}`)).custom_id as string;
    const said: { content: string; ephemeral: boolean }[] = [];
    const say = async (reply: { content: string; ephemeral: boolean }) => void said.push({ content: reply.content, ephemeral: reply.ephemeral });
    const it = {
      id: `press-${++presses}`, customId, said, message, user: { id: user, username: "someone", globalName: "Someone" }, client: discord.client,
      channelId: thread.id, guildId: GUILD, channel: thread, values: picked, component: { label: "Change it" },
      isButton: () => !picked && typed === undefined, isStringSelectMenu: () => picked !== undefined, isModalSubmit: () => typed !== undefined,
      fields: { getTextInputValue: () => typed },
      reply: vi.fn(say), followUp: vi.fn(say), deferUpdate: vi.fn(acknowledge), showModal: vi.fn(async (_: any) => {}),
      editReply: vi.fn(async ({ components }: { components: any[] }) => void (message.sent.components = components)),
    };
    await handleAppPress(appPress(it as never)!);
    return it;
  }
  const answer = (id: string, body: object = {}, app?: string) => request("POST", `presses/${id}`, body, app);
  const works = () => thread.messageList[0].sent!.components!.flatMap((row) => row.components).filter((one: any) => !one.disabled).length;

  it("finds the options ticked that were chosen already", async () => {
    const chosen = (many: boolean, ...ids: string[]) => [{ ...menus[0], many, options: menus[0].options.map((one) => ({ ...one, ...(ids.includes(one.id) ? { chosen: true } : {}) })) }];
    const shown = () => thread.messageList[0].sent.components[0].components[0].options.map((one: any) => one.default === true);
    expect(shown()).toEqual([false, false]);
    await put("quote-17", { text: "Send it?", buttons, menus: chosen(true, "s", "l") });
    expect(shown()).toEqual([true, true]);
    expect((await put("quote-17", { text: "Send it?", buttons, menus: chosen(false, "l") })).status).toBe(200);
    expect(shown()).toEqual([false, true]);
    expect(await put("quote-17", { text: "Send it?", buttons, menus: chosen(false, "s", "l") })).toMatchObject({ status: 400 });
  });

  it("reaches the app that posted the button, and the answer reaches the person", async () => {
    const it = await press("yes");
    expect(it.deferUpdate).toHaveBeenCalled();
    expect(await events()).toEqual([{
      type: "pressed", at: expect.any(String), place: `discord:${thread.id}`, parent: `discord:${channel.id}`, press: it.id, until: expect.any(String),
      message: { id: thread.messageList[0].id, sentBy: { app: "desk", id: "quote-17" } }, control: "yes", by: { id: OPERATOR, name: "Someone", role: "operator" },
    }]);
    expect(await events("other")).toEqual([]);
    expect((await answer(it.id, {}, "other")).status).toBe(410);
    expect(await answer(it.id, { text: "The price has changed." })).toEqual({ status: 200, body: {} });
    expect(it.said).toEqual([{ content: "The price has changed.", ephemeral: true }]);
    expect(works()).toBe(4);
    expect((await answer(it.id)).status).toBe(410);
  });

  it("can be the last one: then nothing on the message works, also after a restart, until it has other buttons", async () => {
    const it = await press("yes");
    await answer(it.id, { text: "Sent.", everyone: true, close: true });
    expect(it.said).toEqual([]);
    expect(thread.said).toEqual(["Send it?", "Sent."]);
    expect((await request("GET", `places/discord:${thread.id}/messages`)).body.messages[1].sentBy).toEqual({ app: "desk", id: `press-${it.id}` });
    expect(works()).toBe(0);
    const styles = thread.messageList[0].sent!.components![1].components.map((one: any) => one.style);
    expect(styles).toEqual([3, 2, 2]); // the one that was used keeps its color

    bot.stop();
    connect();
    expect((await press("no")).said).toEqual([{ content: "This does not work any more.", ephemeral: true }]);
    await put("quote-17", { text: "Sent at ten.", buttons, menus });
    expect(works()).toBe(0);
    expect((await request("GET", "messages/quote-17")).body.used).toBe("yes");
    await put("quote-17", { text: "Again?", buttons: [{ id: "again", label: "Again" }] });
    expect(works()).toBe(1);
    expect((await press("again")).said).toEqual([]);
  });

  it("brings what was picked, and what was typed after a question", async () => {
    const menu = await press("size", { picked: ["s", "l"] });
    await answer(menu.id);
    const button = await press("change");
    expect(button.showModal.mock.calls[0][0].toJSON()).toMatchObject({ custom_id: button.customId, title: "Change it", components: [{ label: "What should be different?" }] });
    const box = await press("change", { typed: " Two of them " });
    await answer(box.id);
    expect((await events()).map(({ control, picked, text }: any) => ({ control, picked, text }))).toEqual([
      { control: "size", picked: ["s", "l"], text: undefined }, { control: "change", picked: undefined, text: "Two of them" },
    ]);
  });

  it.each([
    ["allowed", undefined, [OPERATOR, ALLOWED], [STRANGER]],
    ["operator", ["operator"], [OPERATOR], [ALLOWED, STRANGER]],
    ["one person", [STRANGER], [STRANGER], [OPERATOR, ALLOWED, OTHER]],
    ["anyone", ["anyone"], [OPERATOR, STRANGER], []],
  ])("counts only from whom it is for: %s", async (_who, who, yes, no) => {
    await put("for", { text: "Send it?", buttons, ...(who ? { for: who } : {}) });
    const message = thread.messageList[1];
    for (const user of no) expect((await press("yes", { user, message })).said).toEqual([{ content: "This is not for you.", ephemeral: true }]);
    expect(await events()).toEqual([]);
    for (const user of yes) await answer((await press("yes", { user, message })).id);
    expect((await events()).map(({ by }: any) => by.id)).toEqual(yes);
  });

  it("has to wait for the one before, on the same message", async () => {
    const first = await press("yes");
    expect((await press("yes")).said).toEqual([{ content: expect.stringContaining("One moment"), ephemeral: true }]);
    expect(await events()).toHaveLength(1);
    await answer(first.id);
    expect((await press("yes")).said).toEqual([]);
  });

  it("that the app does not answer says so after half a minute, and can be tried again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const it = await press("yes");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(it.said).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(it.said).toEqual([{ content: "There was no answer. Look whether something happened before you try again.", ephemeral: true }]);
    expect((await answer(it.id)).status).toBe(410);
    expect((await press("yes")).said).toEqual([]);
  });

  it("after an answer is not told that there was none", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const it = await press("yes");
    await answer(it.id, { text: "Sent." });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(it.said).toHaveLength(1);
  });

  it("counts when Discord says that it was acknowledged before, and only the answer to that was lost", async () => {
    const it = await press("yes", { acknowledge: async () => { throw refused(400, 40060); } });
    expect(await events()).toHaveLength(1);
    expect((it as { deferred?: boolean }).deferred).toBe(true);
    expect((await answer(it.id)).status).toBe(200);
  });

  it("before Discord has answered whoever posted the message counts, and settles that it is there", async () => {
    lose(...Array.from({ length: 3 }, () => new Error("aborted")));
    await put("slow", { text: "Send it?", buttons });
    await press("yes", { message: thread.messageList[1] });
    expect(await events()).toHaveLength(1);
    expect((await request("GET", "messages/slow")).body).toMatchObject({ state: "sent", message: thread.messageList[1].id });
  });

  it("shows the text also when the buttons cannot be switched off, and the next change makes up for that", async () => {
    const it = await press("yes");
    it.editReply.mockRejectedValueOnce(new Error("aborted"));
    expect(await answer(it.id, { text: "Paid.", close: true })).toMatchObject({ status: 502, body: { error: expect.stringContaining("your answer counts") } });
    expect(it.said).toEqual([{ content: "Paid.", ephemeral: true }]);
    expect((await press("yes")).said[0].content).toBe("This does not work any more.");
    expect(works()).toBe(4);
    await put("quote-17", { text: "Send it?", buttons, menus });
    expect(works()).toBe(0);
  });

  it("while the last one is being shown does not count", async () => {
    const it = await press("yes");
    let shown = () => {};
    it.editReply.mockImplementationOnce(() => new Promise<void>((resolve) => (shown = resolve)));
    const answered = answer(it.id, { close: true });
    await settled();
    expect((await press("no")).said[0].content).toMatch(/One moment|does not work/);
    expect((await answer(it.id)).status).toBe(410);
    shown();
    expect((await answered).status).toBe(200);
    expect(await events()).toHaveLength(1);
  });

  it("that Discord no longer takes an answer for does not reach the app", async () => {
    const message = thread.messageList[0];
    const late = press("yes", { message: { id: message.id, get sent() { return message.sent; } } });
    await late;
    await answer((await late).id);
    cursor = (await request("GET", "events")).body.cursor;
    const failing = { ...(await late), id: "late", deferUpdate: async () => { throw refused(404, 10062); } };
    await expect(handleAppPress(failing as never)).rejects.toThrow();
    expect(await events()).toEqual([]);
    expect((await press("yes")).said).toEqual([]); // nobody waits for the late one
  });

  it("is answered in the app's own words, for everything the bot says by itself", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const notices = { notYours: "Not yours", busy: "Wait", noAnswer: "Nobody there", closed: "Over" };
    await put("own", { text: "Send it?", buttons, notices });
    const message = thread.messageList[1];
    const words = async (user = OPERATOR) => (await press("yes", { user, message })).said[0]?.content;
    expect(await words(STRANGER)).toBe("Not yours");
    const first = await press("yes", { message });
    expect(await words()).toBe("Wait");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(first.said[0].content).toBe("Nobody there");
    await answer((await press("yes", { message })).id, { close: true });
    expect(await words()).toBe("Over");
  });

  it.each([
    ["the app may no longer work there", () => configure({ desk: { needs: ["chat"], places: [] } })],
    ["the app is gone", () => configure({})],
    ["the message is of another database", () => getDb().exec("UPDATE app_messages SET message_id = '1'")],
    ["the row is gone", () => getDb().exec("DELETE FROM app_messages")],
  ])("does nothing when %s", async (_what, change) => {
    change();
    expect((await press("yes")).said).toEqual([{ content: "This does not work any more.", ephemeral: true }]);
  });
});
