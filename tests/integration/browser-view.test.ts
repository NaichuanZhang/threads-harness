// The live view over a real local server: who gets in, and what a viewer can do.
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { BrowserSession } from "../../src/browser/browser-session.js";
import { openBrowser, setBrowserLauncher, stopAllBrowsers } from "../../src/browser/manager.js";
import { mintViewerToken } from "../../src/browser/tokens.js";
import { urlGateOptionsFromEnv } from "../../src/browser/url-gate.js";
import { viewBaseUrl, viewHost, viewPort } from "../../src/browser/view-config.js";
import { isBrowserViewRunning, startBrowserView, type BrowserViewServer } from "../../src/browser/view.js";
import { initDb } from "../../src/db/index.js";
import { getRecentLogs } from "../../src/logging/queries.js";

const USER = "100000000000000001";
let view: BrowserViewServer;
let session: BrowserSession;
let base: string;

/** Answers every DevTools call, so a browser can open without Chromium. */
function fakePage() {
  const loaded = new Set<(p: unknown) => void>();
  return {
    closed: false,
    async send(method: string) {
      if (method === "Page.navigate") queueMicrotask(() => loaded.forEach((fn) => fn({})));
      if (method === "Runtime.evaluate") return { result: { value: JSON.stringify(["https://example.com/", "Example"]) } };
      if (method === "Page.captureScreenshot") return { data: Buffer.from("jpeg").toString("base64") };
      return {};
    },
    on: (method: string, fn: (p: unknown) => void) => {
      if (method === "Page.loadEventFired") loaded.add(fn);
      return () => loaded.delete(fn);
    },
    onClose: () => () => {},
    close() {},
  };
}

beforeEach(async () => {
  setBrowserLauncher((async () => ({ page: fakePage(), kill: async () => {}, killSync: () => {}, onExit: () => {} })) as never);
  session = (await openBrowser("chan-view")).session;
  view = startBrowserView({ port: 0, host: viewHost({}) });
  await once(view.server, "listening");
  base = `127.0.0.1:${(view.server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  view.close();
  await stopAllBrowsers();
  setBrowserLauncher();
});

const path = (id = session.id, token = mintViewerToken(session.id, USER).token) => `/browser/${id}?t=${token}`;
const get = (p: string, init?: RequestInit) => fetch(`http://${base}${p}`, init);

/** Connects and collects the JSON messages; `status` is set when the handshake is refused. */
async function connect(p: string) {
  const ws = new WebSocket(`ws://${base}/ws${p}`);
  const states: Array<Record<string, unknown>> = [];
  ws.on("message", (data, binary) => { if (!binary) states.push(JSON.parse(data.toString())); });
  const status = await new Promise<number | undefined>((resolve, reject) => {
    ws.on("open", () => resolve(undefined));
    ws.on("unexpected-response", (_req, res) => { resolve(res.statusCode); ws.terminate(); });
    ws.on("error", (err) => { if (!/closed before/.test(err.message)) reject(err); });
  });
  return { ws, states, status };
}

describe("live view page", () => {
  it("listens on this machine only by default", () => {
    expect((view.server.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  it("opens with a valid link, and tells caches and other sites to stay away", async () => {
    const res = await get(path());
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<canvas");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("refuses a missing, wrong or borrowed token", async () => {
    const other = mintViewerToken("another-browser", USER).token;
    for (const token of ["", "x".repeat(43), other]) expect((await get(path(session.id, token))).status).toBe(403);
  });

  it("serves nothing else", async () => {
    for (const p of ["/", "/api/skills", "/api/health", "/browser/", "/browser/../x", "/browser/a%2Fb?t=1", "//"]) {
      expect((await get(p)).status, p).toBe(404);
    }
    expect((await get(path(), { method: "POST" })).status).toBe(404);
  });
});

describe("live view socket", () => {
  it("sends the state, and lets the viewer take control and hand it back", async () => {
    const { ws, states } = await connect(path());
    await vi.waitFor(() => expect(states.at(-1)).toMatchObject({ t: "state", state: "running" }));
    ws.send(JSON.stringify({ t: "take" }));
    await vi.waitFor(() => expect(states.at(-1)).toMatchObject({ state: "human-control" }));
    ws.close();
    // Leaving without handing back must not leave the browser locked.
    await vi.waitFor(() => expect(session.state).toBe("running"));
  });

  it("refuses a bad token and an unknown path", async () => {
    expect((await connect(path(session.id, "x".repeat(43)))).status).toBe(403);
    expect((await connect("/logs")).status).toBe(404);
  });

  it("survives a request with a malformed address or host", async () => {
    const upgrade = async (target: string, host: string) => {
      const socket = createConnection(Number(base.split(":")[1]), "127.0.0.1");
      let reply = "";
      socket.on("data", (chunk) => (reply += chunk));
      socket.write(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
      await once(socket, "close");
      return reply;
    };
    expect(await upgrade("//", "localhost")).toContain("404");
    expect(await upgrade("/ws/browser/%", "localhost")).toContain("404");
    expect(await upgrade(`/ws/browser/${session.id}`, "a b")).toContain("403");
    expect((await get(path())).status).toBe(200);
  });
});

describe("live view settings", () => {
  it("have defaults and can be changed", () => {
    expect([viewPort({}), viewHost({}), viewBaseUrl({})]).toEqual([3000, "127.0.0.1", "http://localhost:3000"]);
    const env = { BROWSER_VIEW_PORT: "4000", BROWSER_VIEW_HOST: "0.0.0.0", BROWSER_VIEW_URL: "https://bot.example/" };
    expect([viewPort(env), viewHost(env), viewBaseUrl(env)]).toEqual([4000, "0.0.0.0", "https://bot.example"]);
    expect(viewBaseUrl({ BROWSER_VIEW_PORT: "4000" })).toBe("http://localhost:4000");
    expect(viewPort({ BROWSER_VIEW_PORT: "nope" })).toBe(3000);
  });

  it("still go by the names they had with the dashboard, until the new one is set", () => {
    const old = { GATEWAY_PORT: "4000", GATEWAY_HOST: "0.0.0.0", GATEWAY_PUBLIC_URL: "https://bot.example/" };
    expect([viewPort(old), viewHost(old), viewBaseUrl(old)]).toEqual([4000, "0.0.0.0", "https://bot.example"]);
    const both = { ...old, BROWSER_VIEW_PORT: "5000", BROWSER_VIEW_HOST: "127.0.0.1", BROWSER_VIEW_URL: "http://localhost:5000" };
    expect([viewPort(both), viewHost(both), viewBaseUrl(both)]).toEqual([5000, "127.0.0.1", "http://localhost:5000"]);
    expect([viewPort({ GATEWAY_PORT: "" }), viewHost({ GATEWAY_HOST: "" })]).toEqual([3000, "127.0.0.1"]);
    // The agent's browser must stay away from that port too.
    expect(urlGateOptionsFromEnv(old).viewPort).toBe(4000);
  });

  it("a port in use costs the live view, not the bot, and /logs says so", async () => {
    initDb();
    const taken = createServer().listen(0, "127.0.0.1");
    await once(taken, "listening");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(isBrowserViewRunning()).toBe(true);
    expect(await view.started).toBe(true);
    const second = startBrowserView({ port: (taken.address() as AddressInfo).port, host: "127.0.0.1" });
    expect(await second.started).toBe(false);
    expect(isBrowserViewRunning()).toBe(false);
    expect(getRecentLogs({ sinceMs: 60_000, limit: 1 })[0]).toMatchObject({
      category: "browser",
      message: expect.stringContaining("cannot listen"),
      stack: expect.stringContaining("EADDRINUSE"),
    });
    second.close();
    taken.close();
    log.mockRestore();
  });
});
