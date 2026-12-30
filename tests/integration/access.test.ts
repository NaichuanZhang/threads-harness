import { describe, expect, it } from "vitest";
import {
  isDirectMention,
  isMentionOnlyGuild,
  isUserAllowed,
} from "../../src/shared/access.js";
import { parseAppConfig } from "../../src/shared/config.js";

const OPERATOR = "100000000000000001";
const GUEST = "100000000000000002";
const cfg = (discord: Record<string, unknown> = {}, env = {}) =>
  parseAppConfig({ discord: { operatorUserId: OPERATOR, ...discord } }, env);

describe("Discord allowlist", () => {
  it("allows only the operator by default", () => {
    expect(isUserAllowed(OPERATOR, cfg())).toBe(true);
    expect(isUserAllowed(GUEST, cfg())).toBe(false);
  });

  it("rejects empty and missing ids, even with no operator configured", () => {
    const empty = parseAppConfig({});
    for (const c of [cfg(), empty]) {
      expect(isUserAllowed(undefined, c)).toBe(false);
      expect(isUserAllowed(null, c)).toBe(false);
      expect(isUserAllowed("", c)).toBe(false);
    }
    expect(isUserAllowed(OPERATOR, empty)).toBe(false);
  });

  it("adds ids from the config file", () => {
    const c = cfg({ allowedUserIds: [GUEST] });
    const onKey = [{ auth: () => "api" as const }];
    expect(isUserAllowed(GUEST, c, onKey)).toBe(true);
    expect(isUserAllowed(OPERATOR, c, onKey)).toBe(true);
    expect(isUserAllowed("222222222222222222", c)).toBe(false);
  });

  it("never locks the operator out, whatever the env allowlist says", () => {
    expect(isUserAllowed(OPERATOR, cfg({}, { ALLOWED_USER_IDS: GUEST }))).toBe(true);
    expect(isUserAllowed(OPERATOR, cfg({}, { ALLOWED_USER_IDS: "garbage" }))).toBe(true);
  });
});

describe("mention-only servers", () => {
  const GUILD = "100000000000000003";
  const BOT = "100000000000000004";

  it("matches only listed guilds, and never a DM", () => {
    const c = cfg({ mentionOnlyGuildIds: ["111111111111111111", GUILD] });
    expect(isMentionOnlyGuild(GUILD, c)).toBe(true);
    expect(isMentionOnlyGuild("222222222222222222", c)).toBe(false);
    expect(isMentionOnlyGuild(null, c)).toBe(false);
    expect(isMentionOnlyGuild("", c)).toBe(false);
    expect(isMentionOnlyGuild(GUILD, cfg())).toBe(false);
  });

  it("counts only a direct tag of the bot", () => {
    expect(isDirectMention(`<@${BOT}> hi`, BOT)).toBe(true);
    expect(isDirectMention(`hi <@!${BOT}>`, BOT)).toBe(true);
    expect(isDirectMention("minimax", BOT)).toBe(false);
    expect(isDirectMention("@everyone", BOT)).toBe(false);
    expect(isDirectMention(`<@&${BOT}>`, BOT)).toBe(false);
    expect(isDirectMention(`<@${GUEST}>`, BOT)).toBe(false);
  });
});

// Behaviour of the Discord handlers needs a live client, so pin the wiring at
// source level: if someone removes a check, this fails.
import { readFileSync } from "node:fs";

describe("access wiring", () => {
  const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

  it("checks the allowlist before handling messages, DMs and interactions", () => {
    const client = read("src/bot/client.ts");
    expect(client.match(/(isUserAllowed|mayWriteIn)\(/g)?.length).toBeGreaterThanOrEqual(2);
    const commands = read("src/bot/commands.ts");
    const handler = commands.slice(commands.indexOf("export async function handleInteraction"));
    expect(handler.indexOf("isUserAllowed(")).toBeGreaterThan(-1);
    expect(handler.indexOf("isUserAllowed(")).toBeLessThan(handler.indexOf("interaction.isAutocomplete()"));
  });

  it("requires a direct mention in mention-only servers before the thread/monitor shortcut", () => {
    const messages = read("src/bot/messages.ts");
    const handler = messages.slice(messages.indexOf("export async function handleMessage"));
    const gate = handler.indexOf("isMentionOnlyGuild(message.guildId)");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(handler.indexOf("!inBotThread &&"));
    expect(read("src/sdk/session.ts")).toContain("isMentionOnlyGuild(session.guildId)");
  });
});
