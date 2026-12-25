// Which delivery failures may be tried again. A real discord.js client talks to
// a stand-in for the Discord API on this machine, so the errors are the real ones.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "discord.js";
import { checkChannel, deliverText } from "../../src/cron/deliver.js";
import { describeError, isTemporaryError } from "../../src/cron/errors.js";

const DM = "100000000000000003";
const USER = "100000000000000004";

let server: Server;
let client: Client;
/** Messages the stand-in took. */
let posted: string[];
/** What the stand-in does with a request, by method. */
let answer: Record<string, (res: ServerResponse) => void>;

const json = (status: number, body: object) => (res: ServerResponse) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const hangUp = (res: ServerResponse) => void res.destroy();
// Without last_message_id, discord.js takes a cached channel for incomplete and always asks again.
const channel = { id: DM, type: 1, last_message_id: null, recipients: [{ id: USER, username: "someone", discriminator: "0" }] };
const message = { id: "100000000000000005", channel_id: DM, content: "hi", author: channel.recipients[0], attachments: [], embeds: [] };

/** What the cron service does for one run. Returns the error, if any. */
async function attempt(text = "hi", on: { channels: unknown } = client): Promise<unknown> {
  try {
    await checkChannel(on, DM);
    await deliverText(on, DM, text);
    return undefined;
  } catch (err) {
    return err;
  }
}

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  posted = [];
  answer = { GET: json(200, channel), POST: json(200, message) };
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "POST") posted.push(JSON.parse(body).content);
      answer[req.method!]!(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  client = new Client({ intents: [], rest: { api: `http://127.0.0.1:${port}/api`, retries: 0 } });
  client.rest.setToken("stand-in");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await client.destroy();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const stopServer = async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
};

describe("checkChannel and deliverText", () => {
  it("posts the text", async () => {
    expect(await attempt()).toBeUndefined();
    expect(posted).toEqual(["hi"]);
  });

  it("can be tried again when there is no connection, also for a cached channel", async () => {
    await checkChannel(client, DM);
    expect(client.channels.cache.has(DM)).toBe(true);
    await stopServer();
    expect(isTemporaryError(await attempt())).toBe(true);
    expect(posted).toEqual([]);
  });

  it("can be tried again when a login page answers in place of Discord", async () => {
    // Such a network often answers on the HTTPS port without a valid handshake.
    client.rest.options.api = client.rest.options.api.replace("http:", "https:");
    const err = await attempt();
    expect((err as { code?: string }).code).toMatch(/SSL|EPROTO/);
    expect(isTemporaryError(err)).toBe(true);
  });

  it.each([
    ["a 5xx answer", json(503, {})],
    ["a lost connection", hangUp],
  ])("can be tried again after %s, as long as nothing was posted", async (_name, fail) => {
    answer.GET = fail;
    expect(isTemporaryError(await attempt())).toBe(true);
    expect(posted).toEqual([]);
  });

  it.each([
    ["a 5xx answer", json(503, {})],
    ["a lost connection", hangUp],
  ])("is not tried again after %s to the message, which may have arrived", async (_name, fail) => {
    answer.POST = fail;
    const err = await attempt();
    expect(posted).toEqual(["hi"]);
    expect(isTemporaryError(err)).toBe(false);
    expect(describeError(err)).toMatch(/may have arrived/);
  });

  it("is not tried again when only the first part arrived", async () => {
    answer.POST = (res) => (posted.length === 1 ? json(200, message) : hangUp)(res);
    expect(isTemporaryError(await attempt("a".repeat(2_500)))).toBe(false);
    expect(posted).toHaveLength(2);
  });

  it.each([
    ["a missing channel", "GET", json(404, { code: 10003, message: "Unknown Channel" }), "Unknown Channel"],
    ["no permission", "POST", json(403, { code: 50013, message: "Missing Permissions" }), "Missing Permissions"],
  ])("fails for good on %s", async (_name, method, fail, text) => {
    answer[method] = fail;
    const err = await attempt();
    expect(isTemporaryError(err)).toBe(false);
    expect(describeError(err)).toBe(text);
  });

  it("can be tried again when creating the thread in a server channel fails", async () => {
    const send = vi.fn();
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const text = { id: "c", type: 0, send, threads: { create: async () => { throw refused; } } };
    const err = await attempt("hi", { channels: { fetch: async () => text } });
    expect(isTemporaryError(err)).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("fails for good when the bot is no longer in the server", async () => {
    // discord.js answers null for a channel of a server it does not know.
    const err = await attempt("hi", { channels: { fetch: async () => null } });
    expect(isTemporaryError(err)).toBe(false);
    expect(describeError(err)).toMatch(/not found/);
  });
});

describe("isTemporaryError", () => {
  const coded = (code: string) => Object.assign(new Error(code), { code });

  it.each([
    ["no DNS", coded("EAI_AGAIN")],
    ["no route", coded("ENETUNREACH")],
    ["a connect timeout", coded("UND_ERR_CONNECT_TIMEOUT")],
    ["a request discord.js gave up on", Object.assign(new Error("aborted"), { name: "AbortError" })],
    ["a failed fetch()", new TypeError("fetch failed", { cause: coded("ECONNRESET") })],
    ["the certificate of a login page", coded("DEPTH_ZERO_SELF_SIGNED_CERT")],
    ["a certificate for another host", coded("ERR_TLS_CERT_ALTNAME_INVALID")],
    ["a certificate that looks expired, as with a wrong clock", coded("CERT_HAS_EXPIRED")],
    ["a failed TLS handshake", coded("ERR_SSL_WRONG_VERSION_NUMBER")],
    ["a host whose addresses all failed", new AggregateError([coded("ENETUNREACH"), coded("ETIMEDOUT")])],
  ])("is true for %s", (_name, err) => {
    expect(isTemporaryError(err)).toBe(true);
  });

  it.each([
    ["a plain error", new Error("no delivery channel configured")],
    ["a job that took too long", new Error("Timeout: job \"x\" exceeded 600s limit")],
    ["something that is not an error", "ECONNRESET"],
    ["nothing", undefined],
  ])("is false for %s", (_name, err) => {
    expect(isTemporaryError(err)).toBe(false);
  });

  it("gives an error without a message a readable text", () => {
    expect(describeError(Object.assign(new AggregateError([]), { code: "ENETUNREACH" }))).toBe("ENETUNREACH");
  });
});
