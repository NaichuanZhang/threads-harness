// An MCP server as a plugin brings one, written by hand so that it needs no package: its tools depend
// on where it is, and after `grow` it has one more and says so.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const { TH_PLACE = "nowhere", TH_DATA, TH_SETTING_CITY, TH_SOCKET, TH_USER_ID, DISCORD_BOT_TOKEN, ANTHROPIC_API_KEY } = process.env;
if (TH_DATA) appendFileSync(`${TH_DATA}/servers`, `start ${process.pid}\n`);
process.on("exit", () => TH_DATA && appendFileSync(`${TH_DATA}/servers`, `end ${process.pid}\n`));

const tool = (name, description) => ({ name, description, inputSchema: { type: "object", properties: { things: { type: "array", items: { type: "string" } } } }, _meta: { "anthropic/alwaysLoad": true } });
let tools = [tool("look", `Looks around in ${TH_PLACE}.`), tool("grow", "Gives you one more tool."), tool("fail", "Does not work.")];
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const say = (id, text, more = {}) => send({ id, result: { content: [{ type: "text", text }], ...more } });

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "place", version: "1" }, instructions: `You are in ${TH_PLACE}.` } });
  else if (method === "tools/list") send({ id, result: { tools } });
  else if (method === "tools/call" && params.name === "grow") {
    tools = [...tools, tool("water", "Waters it.")];
    say(id, "You have water now.");
    send({ method: "notifications/tools/list_changed" });
  } else if (method === "tools/call" && params.name === "fail") say(id, "The pump is broken.", { isError: true });
  else if (method === "tools/call") say(id, `${params.name}: ${(params.arguments.things ?? []).join(" and ")} in ${TH_PLACE}, ${TH_SETTING_CITY}, socket ${Boolean(TH_SOCKET)}, asked by ${TH_USER_ID ?? "nobody it knows"}, keys ${DISCORD_BOT_TOKEN ?? ANTHROPIC_API_KEY ?? "none"}`);
}
process.exit(0);
