// ---------------------------------------------------------------------------
// Control socket: the bot's local-only interface for its own helpers.
//
// Plain HTTP over a unix socket (data/control.sock), so there is no network
// port and no token: only the user that runs the bot can open the file (0600).
//
//   GET    /health        the watchdog daemon's probe
//   GET    /cron          list jobs            (for local scripts and skills)
//   POST   /cron          create a job
//   PUT    /cron/:id      change a job
//   DELETE /cron/:id      remove a job
//   GET    /skills        list skills        
//   POST   /skills        install { source: "upload", ... }, or ask the operator for one
//                         from { source: "github", ... }
//   PUT    /skills/:id    { enabled?, content? }
//   DELETE /skills/:id    remove a skill
//   GET    /places        where apps with the need "places" work
//   DELETE /places/:app   take back what one said, also what it kept apart
//   *      /v0/...        the interface for apps, see interface/routes.ts
//
// Try it: curl -s --unix-socket data/control.sock http://bot/health
// ---------------------------------------------------------------------------

import { chmodSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CronService } from "../cron/service.js";
import { parseCronJobCreate, parseCronJobPatch } from "../cron/validate.js";
import { allKept, forgetPlaces } from "../interface/place-store.js";
import type { AppRoutes } from "../interface/routes.js";
import { getHealth } from "./health.js";
import { DATA_DIR } from "../shared/paths.js";
import type { SkillService } from "../skills/service.js";
import type { SkillInstallGitHub } from "../skills/types.js";

/** The daemon and the skills build this same path; keep them in step. */
export const CONTROL_SOCKET_PATH = join(DATA_DIR, "control.sock");

const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Longer than it takes to replace a leftover. */
const SETTLE_MS = 250;

export interface ControlServices {
  cronService: Pick<CronService, "list" | "add" | "update" | "remove">;
  skillService: Pick<SkillService, "list" | "installFromUpload" | "update" | "remove">;
  /** Shows the operator a skill from GitHub, who decides. */
  askForSkill: (request: SkillInstallGitHub) => Promise<void>;
  apps: Pick<AppRoutes, "handle">;
}

interface Reply {
  status: number;
  body: unknown;
}

class BadRequest extends Error {}

const ok = (body: unknown, status = 200): Reply => ({ status, body });
const notFound = (what: string): Reply => ({ status: 404, body: { error: `${what} not found` } });

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BadRequest("body too large");
    chunks.push(chunk as Buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("body is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BadRequest("body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new BadRequest("the address is not encoded as it should be");
  }
}

/** Run a check on the request body; what it throws is the caller's mistake. */
function checked<T>(parse: (body: unknown) => T, body: unknown): T {
  try {
    return parse(body);
  } catch (err) {
    throw new BadRequest(err instanceof Error ? err.message : String(err));
  }
}

async function handle(req: IncomingMessage, services: ControlServices | undefined): Promise<Reply> {
  const { pathname, searchParams: query } = new URL(req.url ?? "/", "http://bot");
  if (req.method === "GET" && /^\/health\/?$/.test(pathname)) {
    const health = getHealth();
    return ok(health, health.status === "ok" ? 200 : 503);
  }
  if (!services) return { status: 503, body: { error: "the bot is still starting" } };
  const { cronService, skillService, apps } = services;
  if (pathname.startsWith("/v0/")) {
    const path = pathname.slice("/v0/".length).split("/").map(decoded);
    return apps.handle({ method: req.method ?? "", path, query, app: req.headers["th-app"]?.toString(), body: () => readJson(req) });
  }
  const [resource, rawId, ...extra] = pathname.split("/").filter(Boolean);
  const id = rawId === undefined ? undefined : decodeURIComponent(rawId);
  const route = extra.length ? "" : `${req.method} ${resource}${id === undefined ? "" : "/:id"}`;

  switch (route) {
    case "GET cron":
      return ok({ jobs: cronService.list() });
    case "POST cron":
      return ok(cronService.add(checked(parseCronJobCreate, await readJson(req))), 201);
    case "PUT cron/:id": {
      const job = cronService.update(id!, checked(parseCronJobPatch, await readJson(req)));
      return job ? ok(job) : notFound("cron job");
    }
    case "DELETE cron/:id":
      return cronService.remove(id!) ? ok({ ok: true }) : notFound("cron job");

    case "GET skills":
      return ok({ skills: skillService.list() });
    case "POST skills": {
      const { source, content, url, name } = (await readJson(req)) as Record<string, string | undefined>;
      if (source === "github") {
        if (!url) throw new BadRequest("url is required for a GitHub install");
        await services.askForSkill({ url, name }).catch((err: unknown) => {
          throw new BadRequest(err instanceof Error ? err.message : String(err));
        });
        return ok({ state: "asked", message: "The operator was asked in a direct message. The skill is there once they agree, not before." }, 202);
      }
      if (source === "upload") {
        if (!content) throw new BadRequest("content is required for an upload");
        return ok(await skillService.installFromUpload({ content, name }), 201);
      }
      throw new BadRequest("source must be 'upload' or 'github'");
    }
    case "PUT skills/:id": {
      const { enabled, content } = (await readJson(req)) as { enabled?: boolean; content?: string };
      const skill = await skillService.update(id!, { enabled, content });
      return skill ? ok(skill) : notFound("skill");
    }
    case "DELETE skills/:id":
      return checked(() => skillService.remove(id!), undefined) ? ok({ ok: true }) : notFound("skill");

    case "GET places":
      return ok({ apps: allKept() });
    case "DELETE places/:id":
      return forgetPlaces(id!) ? ok({ ok: true }) : notFound("app with places of its own");

    default:
      return notFound("route");
  }
}

/** True when something answers on the socket, false when the file is a leftover. */
function isSocketLive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** Another bot that started at the same moment has seen the same leftover, and may have replaced ours with its own. */
async function nobodyElseDid(path: string): Promise<void> {
  const inode = () => statSync(path, { throwIfNoEntry: false })?.ino;
  const ours = inode();
  await sleep(SETTLE_MS);
  if (inode() !== ours) throw new Error(`another bot has just started (it took over ${path})`);
}

export interface ControlServer {
  /** From now on it answers more than /health. */
  serve: (services: ControlServices) => void;
  close: () => void;
}

/**
 * Start listening. Whoever has the socket is the bot of this data folder, so this is
 * the first thing a bot does, before it opens the database or connects. A SIGKILLed
 * one leaves its socket file behind, so a dead one is replaced; a live one means that
 * another bot is running, and this rejects rather than taking the socket away from it.
 */
export async function startControlServer(path = CONTROL_SOCKET_PATH): Promise<ControlServer> {
  let services: ControlServices | undefined;
  const server = createServer((req, res) => {
    handle(req, services)
      .catch((err): Reply => {
        if (err instanceof BadRequest) return { status: 400, body: { error: err.message } };
        console.error(`[control] ${req.method} ${req.url} failed:`, err);
        return { status: 500, body: { error: String(err) } };
      })
      .then(({ status, body }) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      });
  });

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); // the first start of all
  try {
    await listen(server, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
    if (await isSocketLive(path)) {
      throw new Error(`another bot is already running (it answers on ${path})`);
    }
    unlinkSync(path);
    await listen(server, path);
    await nobodyElseDid(path);
  }
  chmodSync(path, 0o600);
  server.on("error", (err) => console.error("[control] server error:", err));
  console.log(`[control] Listening on ${path}`);

  return {
    serve: (ready) => void (services = ready),
    close: () => {
      // Node removes the socket file itself when the server closes.
      server.close();
      server.closeAllConnections();
    },
  };
}
