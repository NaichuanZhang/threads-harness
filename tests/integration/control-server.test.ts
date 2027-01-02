// The control socket: what the daemon and the skills use to talk to the bot.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { CONTROL_SOCKET_PATH, startControlServer, type ControlServer, type ControlServices } from "../../src/control/server.js";
import { setHealthDiscordClient, setServicesReady } from "../../src/control/health.js";
import { initDb } from "../../src/db/index.js";
import { DATA_DIR } from "../../src/shared/paths.js";

let dir: string;
let sock: string;
let server: ControlServer | null = null;

const services = {
  cronService: {
    list: vi.fn(() => [{ id: "j1" }]),
    add: vi.fn((job: object) => ({ id: "new", ...job })),
    update: vi.fn((id: string, patch: object) => (id === "j1" ? { id, ...patch } : null)),
    remove: vi.fn((id: string) => id === "j1"),
  },
  skillService: {
    list: vi.fn(() => [{ id: "s1", name: "demo" }]),
    installFromUpload: vi.fn(async () => ({ id: "up" })),
    update: vi.fn(async (id: string) => (id === "s1" ? { id } : null)),
    remove: vi.fn((id: string) => id === "s1"),
  },
  askForSkill: vi.fn(async ({ url }: { url: string }) => {
    if (url.includes("nowhere")) throw new Error("There is no SKILL.md in it");
  }),
  apps: {
    handle: vi.fn(async ({ body, query, ...request }: { method: string; query: URLSearchParams; body: () => Promise<unknown> }) =>
      ({ status: 200, body: { ...request, query: query.toString() || undefined, body: request.method === "PUT" ? await body() : undefined } })),
  },
};

function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, method, path, headers }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  });
}

const start = async () => {
  server = await startControlServer(sock);
  server.serve(services as unknown as ControlServices);
  return server;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ctl-"));
  sock = join(dir, "control.sock");
});

afterEach(() => {
  server?.close();
  server = null;
  setServicesReady(false);
  setHealthDiscordClient(null);
  rmSync(dir, { recursive: true, force: true });
});

const JOB = {
  name: "x",
  enabled: true,
  schedule: { type: "every", intervalMs: 60_000 },
  payload: { kind: "agentTurn", message: "hi" },
};

describe("control socket", () => {
  it("is private to the bot's user, and is removed on close", async () => {
    await start();
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    server!.close();
    await vi.waitFor(() => expect(existsSync(sock)).toBe(false));
  });

  it("reports health with the status code the daemon looks at", async () => {
    initDb();
    await start();
    expect(await call("GET", "/health")).toMatchObject({ status: 503, body: { status: "unhealthy" } });
    setHealthDiscordClient({ ws: { status: 0 } });
    setServicesReady(true);
    expect(await call("GET", "/health")).toEqual({ status: 200, body: { status: "ok" } });
  });

  it("hands what apps ask for to their interface, with who asks", async () => {
    await start();
    expect((await call("PUT", "/v0/open/red%20builds", { items: [] }, { "TH-App": "ci" })).body).toEqual({
      method: "PUT", path: ["open", "red builds"], app: "ci", body: { items: [] },
    });
    expect((await call("GET", "/v0/open")).body).toEqual({ method: "GET", path: ["open"] });
    expect((await call("GET", "/v0/events?after=a%201&wait=30")).body).toEqual({ method: "GET", path: ["events"], query: "after=a+1&wait=30" });
    expect((await call("PUT", "/v0/open/red", "no json")).status).toBe(400);
    expect((await call("GET", "/v0/open/%E0%A4%A")).status).toBe(400);
  });

  it("shows where apps work, and takes it back", async () => {
    const { saveKept } = await import("../../src/interface/place-store.js");
    initDb();
    saveKept("inbox", { places: ["discord:100000000000000001"], contexts: {}, answers: {}, keepOpen: [] });
    await start();
    expect((await call("GET", "/places")).body).toEqual({ apps: { inbox: { places: ["discord:100000000000000001"], contexts: {}, answers: {}, keepOpen: [], problems: [] } } });
    expect((await call("DELETE", "/places/inbox")).status).toBe(200);
    expect((await call("DELETE", "/places/inbox")).status).toBe(404);
    expect((await call("GET", "/places")).body).toEqual({ apps: {} });
  });

  it("lists, creates, changes and removes cron jobs", async () => {
    await start();
    expect((await call("GET", "/cron")).body).toEqual({ jobs: [{ id: "j1" }] });
    expect(await call("POST", "/cron", JOB)).toEqual({ status: 201, body: { id: "new", ...JOB } });
    expect(await call("PUT", "/cron/j1", { enabled: false })).toEqual({ status: 200, body: { id: "j1", enabled: false } });
    expect((await call("PUT", "/cron/nope", {})).status).toBe(404);
    expect((await call("PUT", "/cron/j1", { schedule: null })).status).toBe(400);
    expect((await call("DELETE", "/cron/j1")).status).toBe(200);
    expect((await call("DELETE", "/cron/nope")).status).toBe(404);
  });

  it("accepts the change that docs/configuration.md shows", async () => {
    const docs = readFileSync(new URL("../../docs/configuration.md", import.meta.url), "utf8");
    const body = docs.match(/-X PUT http:\/\/bot\/cron\/JOB_ID \\\n\s+-d '([^']+)'/)?.[1] ?? "not documented";
    await start();
    expect(await call("PUT", "/cron/j1", body)).toEqual({ status: 200, body: { id: "j1", ...JSON.parse(body) } });
  });

  it("lists, installs, changes and removes skills", async () => {
    await start();
    expect((await call("GET", "/skills")).body.skills).toHaveLength(1);
    expect((await call("POST", "/skills", { source: "upload", content: "# hi", name: "hi" })).body).toEqual({ id: "up" });
    expect((await call("POST", "/skills", { source: "github", url: "https://github.com/a/b" }))).toMatchObject({ status: 202, body: { state: "asked" } });
    expect(services.askForSkill).toHaveBeenCalledWith({ url: "https://github.com/a/b", name: undefined }); // the operator decides, not whoever is on the socket
    expect(await call("POST", "/skills", { source: "github", url: "https://github.com/a/nowhere" })).toMatchObject({ status: 400, body: { error: "There is no SKILL.md in it" } });
    expect((await call("POST", "/skills", { source: "upload" })).status).toBe(400);
    expect((await call("POST", "/skills", { source: "ftp" })).status).toBe(400);
    expect((await call("PUT", "/skills/s1", { enabled: false })).status).toBe(200);
    expect((await call("DELETE", "/skills/nope")).status).toBe(404);
  });

  it("answers bad input and unknown routes without falling over", async () => {
    await start();
    expect((await call("POST", "/cron", "{nope")).status).toBe(400);
    expect((await call("POST", "/cron", "[]")).status).toBe(400);
    expect((await call("POST", "/cron", { name: "x" })).status).toBe(400);
    const onServer = { payload: { kind: "agentTurn", message: "hi", model: "local" } };
    for (const [method, path] of [["POST", "/cron"], ["PUT", "/cron/j1"]] as const) {
      expect(await call(method, path, { ...JOB, ...onServer })).toMatchObject({ status: 400, body: { error: expect.stringContaining("/thread model:local") } });
    }
    expect((await call("GET", "/")).status).toBe(404);
    expect((await call("GET", "/cron/a/b")).status).toBe(404);
    expect((await call("DELETE", "/cron/%zz")).status).toBe(500);
    services.cronService.add.mockImplementationOnce(() => { throw new Error("bad schedule"); });
    expect(await call("POST", "/cron", JOB)).toMatchObject({ status: 500, body: { error: expect.stringContaining("bad schedule") } });
    expect((await call("GET", "/cron")).status).toBe(200);
  });

  it("replaces the file a killed bot left behind", async () => {
    // A process that dies without closing leaves the socket file in place.
    spawnSync(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(sock)}, () => process.kill(process.pid, "SIGKILL"))`]);
    expect(existsSync(sock)).toBe(true);
    await start();
    expect((await call("GET", "/cron")).status).toBe(200);
  });

  it("lets only one of two start that find the same leftover", async () => {
    spawnSync(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(sock)}, () => process.kill(process.pid, "SIGKILL"))`]);
    const first = startControlServer(sock).then((one) => (server = one), (err: Error) => err);
    await vi.waitFor(async () => expect(await call("GET", "/health").catch(() => undefined)).toBeDefined(), { interval: 5 });
    rmSync(sock); // what the other one does, which looked before this one was there
    const other = createServer();
    await new Promise<void>((r) => other.listen(sock, r));
    expect(String(await first)).toContain("another bot has just started");
    await new Promise((r) => other.close(r));
  });

  it("says that it is still starting, until it can serve", async () => {
    initDb();
    server = await startControlServer(sock);
    expect((await call("GET", "/health")).status).toBe(503);
    expect(await call("GET", "/cron")).toEqual({ status: 503, body: { error: "the bot is still starting" } });
    expect((await call("PUT", "/v0/open/red", { items: [] }, { "TH-App": "ci" })).status).toBe(503);
    await expect(startControlServer(sock)).rejects.toThrow(/already running/); // a second one, at the same time
    server.serve(services as unknown as ControlServices);
    expect((await call("GET", "/cron")).status).toBe(200);
  });

  it("refuses to take the socket from a bot that is still running", async () => {
    const other = createServer();
    await new Promise<void>((r) => other.listen(sock, r));
    await expect(start()).rejects.toThrow(/already running/);
    expect(existsSync(sock)).toBe(true);
    await new Promise((r) => other.close(r));
  });

  it("is where the daemon probes", () => {
    // The daemon imports nothing from the bot, so only a test can keep the two paths equal.
    const daemon = readFileSync(new URL("../../src/daemon/index.ts", import.meta.url), "utf8");
    const rel = daemon.match(/CONTROL_SOCKET = resolve\(DATA_DIR, "([^"]+)"\)/)?.[1];
    expect(join(DATA_DIR, rel ?? "missing")).toBe(CONTROL_SOCKET_PATH);
    expect(daemon).toContain('DATA_DIR = resolve(ROOT, process.env.DISCORDCLAW_DATA_DIR || "data")');
    expect(daemon).toMatch(/socketPath: CONTROL_SOCKET,\s+path: "\/health"/);
  });
});
