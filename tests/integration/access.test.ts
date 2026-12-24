import { describe, expect, it } from "vitest";
import {
  extractToken,
  isDirectMention,
  isGatewayRequestAllowed,
  isLocalRequest,
  isMentionOnlyGuild,
  isUserAllowed,
  tokenMatches,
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
    expect(isUserAllowed(GUEST, c)).toBe(true);
    expect(isUserAllowed(OPERATOR, c)).toBe(true);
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

describe("gateway access", () => {
  it("trusts direct loopback callers", () => {
    expect(isLocalRequest("127.0.0.1", {})).toBe(true);
    expect(isLocalRequest("::1", {})).toBe(true);
    expect(isLocalRequest("::ffff:127.0.0.1", {})).toBe(true);
  });

  it("does not trust tailnet, LAN or missing addresses", () => {
    expect(isLocalRequest("100.64.1.2", {})).toBe(false);
    expect(isLocalRequest("192.168.1.5", {})).toBe(false);
    expect(isLocalRequest(undefined, {})).toBe(false);
  });

  it("does not trust a loopback peer that is a proxy for someone else", () => {
    expect(isLocalRequest("127.0.0.1", { "x-forwarded-for": "8.8.8.8" })).toBe(false);
    expect(isLocalRequest("127.0.0.1", { "cf-connecting-ip": "8.8.8.8" })).toBe(false);
  });

  it("compares tokens in constant time and refuses an empty token", () => {
    expect(tokenMatches("secret", "secret")).toBe(true);
    expect(tokenMatches("secreT", "secret")).toBe(false);
    expect(tokenMatches("secret1", "secret")).toBe(false);
    expect(tokenMatches(undefined, "secret")).toBe(false);
    expect(tokenMatches("", "")).toBe(false);
  });

  it("reads the token from Bearer, x-gateway-token or the query", () => {
    expect(extractToken({ authorization: "Bearer abc" })).toBe("abc");
    expect(extractToken({ "x-gateway-token": "abc" })).toBe("abc");
    expect(extractToken({}, "abc")).toBe("abc");
    expect(extractToken({})).toBeUndefined();
  });

  it("allows remote callers only with the right token", () => {
    const base = { remoteAddress: "100.64.1.2", headers: {}, expectedToken: "secret" };
    expect(isGatewayRequestAllowed(base)).toBe(false);
    expect(isGatewayRequestAllowed({ ...base, queryToken: "nope" })).toBe(false);
    expect(isGatewayRequestAllowed({ ...base, queryToken: "secret" })).toBe(true);
    expect(isGatewayRequestAllowed({ ...base, headers: { authorization: "Bearer secret" } })).toBe(true);
  });

  it("does not trust a web page that calls localhost from this machine", () => {
    const local = { remoteAddress: "127.0.0.1", expectedToken: "secret" };
    const allowed = (headers: Record<string, string>) => isGatewayRequestAllowed({ ...local, headers });
    expect(allowed({ host: "localhost:3000" })).toBe(true);
    expect(allowed({ host: "127.0.0.1:3000", origin: "http://localhost:5173" })).toBe(true);
    expect(allowed({ host: "[::1]:3000", origin: "http://[::1]:3000" })).toBe(true);
    expect(allowed({ host: "localhost:3000", origin: "https://example.com" })).toBe(false);
    expect(allowed({ host: "localhost:3000", origin: "null" })).toBe(false);
    expect(allowed({ host: "rebound.example.com:3000" })).toBe(false);
    expect(allowed({ host: "rebound.example.com", authorization: "Bearer secret" })).toBe(true);
  });

  it("with no GATEWAY_TOKEN set, remote callers are always refused", () => {
    expect(isGatewayRequestAllowed({ remoteAddress: "100.64.1.2", headers: { authorization: "Bearer " }, expectedToken: "" })).toBe(false);
    expect(isGatewayRequestAllowed({ remoteAddress: "127.0.0.1", headers: {}, expectedToken: "" })).toBe(true);
  });
});

// Behaviour of the Discord handlers needs a live client, so pin the wiring at
// source level: if someone removes a check, this fails.
import { readFileSync } from "node:fs";

describe("access wiring", () => {
  const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

  it("checks the allowlist before handling messages, DMs and interactions", () => {
    const client = read("src/bot/client.ts");
    expect(client.match(/isUserAllowed\(/g)?.length).toBeGreaterThanOrEqual(2);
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

  it("gates the dashboard API and log websocket, but not /health", () => {
    const server = read("src/gateway/server.ts");
    expect(server).toContain('req.path === "/health"');
    expect(server.match(/isGatewayRequestAllowed\(/g)?.length).toBe(2);
  });
});
