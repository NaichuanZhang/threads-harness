import { describe, expect, it } from "vitest";
import { parseAppConfig } from "../../src/shared/config.js";
import { resolveMcpServers } from "../../src/shared/mcp-servers.js";

const parse = (mcpServers: unknown) => parseAppConfig({ mcpServers }).mcpServers;

describe("mcpServers in config.json", () => {
  it("is empty by default", () => {
    expect(parseAppConfig({}).mcpServers).toEqual({});
  });

  it("accepts a local command and a remote URL", () => {
    expect(parse({ notes: { command: "npx", args: ["-y", "notes-mcp"] } }).notes).toEqual({
      command: "npx",
      args: ["-y", "notes-mcp"],
      env: {},
    });
    // The form .mcp.json files use.
    expect(parse({ notes: { type: "stdio", command: "npx" } }).notes).toMatchObject({ type: "stdio" });
    expect(parse({ docs: { type: "http", url: "https://example.com/mcp" } }).docs).toEqual({
      type: "http",
      url: "https://example.com/mcp",
      headers: {},
    });
  });

  it("rejects typos, bad names and the bot's own server name", () => {
    expect(() => parse({ notes: { comand: "npx" } })).toThrow();
    expect(() => parse({ "my notes": { command: "npx" } })).toThrow();
    expect(() => parse({ discordclaw: { command: "npx" } })).toThrow(/own server/);
  });
});

describe("resolveMcpServers", () => {
  const servers = parse({
    notes: { command: "npx", args: ["--key=${NOTES_KEY}"], env: { TOKEN: "${NOTES_KEY}" } },
    docs: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${DOCS_KEY}" } },
  });

  it("fills variables from the environment", () => {
    const { servers: filled, skipped } = resolveMcpServers(servers, { NOTES_KEY: "$1-n", DOCS_KEY: "d" });
    expect(skipped).toEqual([]);
    expect(filled.notes).toMatchObject({ args: ["--key=$1-n"], env: { TOKEN: "$1-n" } });
    expect(filled.docs).toMatchObject({ headers: { Authorization: "Bearer d" } });
  });

  it("skips a server whose variable is not set, and keeps the others", () => {
    const { servers: filled, skipped } = resolveMcpServers(servers, { NOTES_KEY: "n", DOCS_KEY: "" });
    expect(Object.keys(filled)).toEqual(["notes"]);
    expect(skipped).toEqual([{ server: "docs", variable: "DOCS_KEY" }]);
  });
});
