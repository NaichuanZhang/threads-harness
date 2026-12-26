// send_card: what Discord gets, and what is refused before it is sent.
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComponentType, ContainerBuilder, MessageFlags } from "discord.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { cardSchema, renderCard, sendCard } from "../../src/agent/cards.js";
import { messageText } from "../../src/shared/message-text.js";

const folder = mkdtempSync(join(tmpdir(), "card-"));
const file = (name: string, content = "x") => {
  mkdirSync(join(folder, name, ".."), { recursive: true });
  writeFileSync(join(folder, name), content);
  return join(folder, name);
};
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const THREAD = 11, TEXT_CHANNEL = 0;

function channelOf(type = THREAD, premiumTier = 0) {
  const send = vi.fn(async (_payload: any) => ({ id: "m1" }));
  const remove = vi.fn(async () => {});
  const thread = { id: "t1", type: THREAD, send, delete: remove };
  const create = vi.fn(async (_options: any) => thread);
  const channel = { id: "c1", type, guild: { premiumTier }, send: type === THREAD ? send : vi.fn(), threads: { create } };
  return { client: { channels: { fetch: async () => channel } }, send, create, remove };
}

const FULL = () => ({
  title: "Release 2.4", text: "All checks passed.", color: "green",
  sections: [
    { text: "What changed", link: { label: "Notes", url: "https://example.com/notes" } },
    { text: "A picture", image: file("a/chart.png") },
    { text: "Only text" },
  ],
  images: ["https://example.com/one.png", file("b/chart.png")],
  details: [{ label: "Test output", note: "42 passed", text: "```\nok\n```" }, { label: "Commits", text: "- a", open: true }],
  files: [file("report.pdf")],
  links: [{ label: "Open", url: "https://example.com" }],
});

describe("send_card", () => {
  it("lays everything out in a card Discord takes", async () => {
    const { client, send } = channelOf();
    expect(await sendCard(client, { ...FULL(), channel_id: "c1" })).toEqual({ success: true, message_id: "m1", channel_id: "c1" });
    const { flags, components, files } = send.mock.calls[0][0];
    expect(flags).toBe(MessageFlags.IsComponentsV2);
    const [card] = components;
    // discord.js checks the parts the way Discord documents them.
    expect(() => new ContainerBuilder(card).toJSON()).not.toThrow();
    expect(card.accent_color).toBe(0x57f287);
    expect(card.components.map((c: { type: number }) => c.type)).toEqual([
      ComponentType.TextDisplay, ComponentType.Section, ComponentType.Section, ComponentType.TextDisplay,
      ComponentType.MediaGallery, ComponentType.Collapsible, ComponentType.File, ComponentType.ActionRow,
    ]);
    // Two files of the same name do not get in each other's way.
    expect(files.map((f: { name: string }) => f.name)).toEqual(["chart.png", "1-chart.png", "report.pdf"]);
    expect(card.components[2].accessory.media.url).toBe("attachment://chart.png");
    expect(card.components[4].items.map((i: { media: { url: string } }) => i.media.url)).toEqual(["https://example.com/one.png", "attachment://1-chart.png"]);
    expect(card.components[5].items[1]).toMatchObject({ label: "Commits", expanded: true });
  });

  it("can be read back as text", () => {
    const text = messageText({ components: renderCard(cardSchema.parse(FULL())) });
    for (const part of ["## Release 2.4", "All checks passed.", "What changed", "ok", "- a"]) expect(text).toContain(part);
  });

  it("opens a thread for it in a channel, as send_message does", async () => {
    const { client, send, create } = channelOf(TEXT_CHANNEL);
    expect(await sendCard(client, { title: "Weekly report", channel_id: "c1" })).toMatchObject({ channel_id: "t1", thread_id: "t1", parent_channel_id: "c1" });
    expect(create.mock.calls[0][0].name).toBe("Weekly report");
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    ["an empty card", {}, /empty/],
    ["too much text", { text: "x".repeat(3000), details: [{ label: "Log", text: "y".repeat(1500) }] }, /4000.*attach the long part/s],
    ["a file that is not there", { files: ["/nowhere/a.txt"] }, /File not found/],
    ["a relative path", { images: ["a.png"] }, /Not an absolute path/],
    ["a link that is no web address", { links: [{ label: "x", url: "javascript:alert(1)" }] }, /links\.0\.url/],
    ["a section with a link and an image", { sections: [{ text: "x", link: { label: "a", url: "https://example.com" }, image: "https://example.com/a.png" }] }, /sections\.0.*not for both/],
    ["a web address as a file", { files: ["https://example.com/log.txt"] }, /files on disk/],
    ["eleven uploads", { images: Array.from({ length: 6 }, (_, i) => file(`many/${i}.png`)), files: Array.from({ length: 5 }, (_, i) => file(`many/${i}.txt`)) }, /11 pictures and files/],
    ["eleven details", { details: Array.from({ length: 11 }, () => ({ label: "x", text: "y" })) }, /details/],
  ])("refuses %s and sends nothing", async (_name, card, why) => {
    const { client, send } = channelOf();
    expect((await sendCard(client, { ...card, channel_id: "c1" })).error).toMatch(why);
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves no empty thread behind when Discord refuses it", async () => {
    const { client, send, remove } = channelOf(TEXT_CHANNEL);
    send.mockRejectedValueOnce(new Error("Missing Permissions"));
    await expect(sendCard(client, { title: "Weekly report", channel_id: "c1" })).rejects.toThrow("Missing Permissions");
    expect(remove).toHaveBeenCalledOnce();
  });

  it("counts all files of one message together", async () => {
    const two = [file("one.bin"), file("two.bin")];
    two.forEach((name) => truncateSync(name, 15 * 1024 * 1024));
    const { client } = channelOf();
    expect((await sendCard(client, { files: two, channel_id: "c1" })).error).toMatch(/together.*30\.0 MB.*25\.0 MB/);
  });

  it("goes by what the server takes for the size of a file", async () => {
    const big = file("big.bin");
    truncateSync(big, 30 * 1024 * 1024);
    const refused = channelOf(THREAD, 0);
    expect((await sendCard(refused.client, { files: [big], channel_id: "c1" })).error).toMatch(/too large.*30\.0 MB.*20\.0 MB/);
    const boosted = channelOf(THREAD, 2);
    expect(await sendCard(boosted.client, { files: [big], channel_id: "c1" })).toHaveProperty("success", true);
  });
});
