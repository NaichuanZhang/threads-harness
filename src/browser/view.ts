// ---------------------------------------------------------------------------
// Browser — live view server
//
// GET /browser/:id?t=<token>        the viewer page
// WS  /ws/browser/:id?t=<token>     JPEG frames out, control + input in
//
// The only network port this bot opens, and only when the browser is on. The
// viewer token (tokens.ts) is the whole access check, on both paths. Frames are
// acked to Chrome only after the socket write completes (see
// BrowserSession.onFrame), so a slow viewer slows the screencast instead of
// buffering it. Input reaches the page only in `human-control`. A viewer that
// took control releases it when it disconnects. `handback` carries the user's
// optional choice + note (validated in BrowserSession.handBack, acked or refused
// back over the socket); `close` closes the browser from any state; any message,
// including the 30 s `ping` heartbeat, counts as takeover activity.
// ---------------------------------------------------------------------------

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import { createLogger } from "../logging/logger.js";
import { closeBrowser, getBrowser } from "./manager.js";
import type { BrowserSession } from "./browser-session.js";
import { VIEWPORT } from "./launch.js";
import { parseHumanInput } from "./page-scripts.js";
import { verifyViewerToken } from "./tokens.js";
import { renderViewerError, renderViewerPage } from "./view-page.js";

const PAGE_PATH_RE = /^\/browser\/([A-Za-z0-9_-]{1,40})$/;
const WS_PATH_RE = /^\/ws\/browser\/([A-Za-z0-9_-]{1,40})$/;
const MAX_CLIENT_MESSAGE_BYTES = 64 * 1024;

const PAGE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const log = createLogger("browser");

export interface BrowserViewServer {
  server: Server;
  /** Settles once it is known whether the live view could take its port. */
  started: Promise<boolean>;
  close: () => void;
}

let running: Server | null = null;

/** False when the live view could not take its port: a link would reach whatever did. */
export function isBrowserViewRunning(): boolean {
  return running?.listening === true;
}

/** Start the live view. A port that is taken costs the live view, not the bot. */
export function startBrowserView(opts: { port: number; host: string }): BrowserViewServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE_BYTES });
  const server = createServer(servePage);
  running = server;
  server.on("upgrade", (request, socket, head) => handleUpgrade(wss, request, socket, head));
  const started = new Promise<boolean>((resolve) => {
    server.on("error", (err) => {
      log.error(`Live view cannot listen on ${opts.host}:${opts.port}`, err);
      resolve(false);
    });
    server.listen(opts.port, opts.host, () => {
      console.log(`[browser] Live view listening on ${opts.host}:${opts.port}`);
      resolve(true);
    });
  });
  return {
    server,
    started,
    close: () => {
      for (const ws of wss.clients) ws.close(1001, "Server shutting down");
      wss.close();
      server.close();
    },
  };
}

function parseUrl(request: IncomingMessage): URL | null {
  try {
    return new URL(request.url ?? "/", "http://localhost");
  } catch {
    return null;
  }
}

function servePage(request: IncomingMessage, response: ServerResponse): void {
  const send = (status: number, html: string) => response.writeHead(status, PAGE_HEADERS).end(html);
  const url = parseUrl(request);
  const id = PAGE_PATH_RE.exec(url?.pathname ?? "")?.[1];
  if (request.method !== "GET" || !url || !id) {
    send(404, renderViewerError("There is nothing here."));
    return;
  }
  if (!verifyViewerToken(url.searchParams.get("t") ?? "", id)) {
    send(403, renderViewerError("This viewer link is invalid or has expired. Press Live view on the browser board in Discord for a new one."));
    return;
  }
  if (!getBrowser(id)) {
    send(404, renderViewerError("That browser is closed."));
    return;
  }
  send(200, renderViewerPage(id));
}

function reject(socket: Duplex, status: string): void {
  try {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // socket already gone
  }
  socket.destroy();
}

function handleUpgrade(wss: WebSocketServer, request: IncomingMessage, socket: Duplex, head: Buffer): void {
  // A client that hangs up mid-handshake must not surface as an uncaught error.
  socket.on("error", () => socket.destroy());
  const url = parseUrl(request);
  const match = WS_PATH_RE.exec(url?.pathname ?? "");
  if (!url || !match) {
    reject(socket, "404 Not Found");
    return;
  }
  const browserId = match[1];
  const grant = verifyViewerToken(url.searchParams.get("t") ?? "", browserId);
  if (!grant) {
    reject(socket, "403 Forbidden");
    return;
  }
  const session = getBrowser(browserId);
  if (!session) {
    reject(socket, "404 Not Found");
    return;
  }
  try {
    wss.handleUpgrade(request, socket, head, (ws) => attachViewer(ws, session, grant.userId));
  } catch (err) {
    console.error("[browser] live view upgrade failed:", err);
    socket.destroy();
  }
}

function attachViewer(ws: WebSocket, session: BrowserSession, userId: string): void {
  let tookControl = false;

  const sendJson = (payload: Record<string, unknown>) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // closing
    }
  };
  const sendState = () =>
    sendJson({
      t: "state",
      state: session.state,
      url: session.url,
      title: session.title,
      reason: session.humanReason,
      controller: session.controllerUserId === userId,
      options: session.handBackOptions,
      width: VIEWPORT.width,
      height: VIEWPORT.height,
    });

  const offs: Array<() => void> = [
    session.on("state", sendState),
    session.on("meta", sendState),
    session.on("closed", () => {
      sendState();
      try {
        ws.close(1000, "browser closed");
      } catch {
        // already closing
      }
    }),
    session.onFrame((frame, done) => {
      if (ws.readyState !== WebSocket.OPEN) {
        done();
        return;
      }
      try {
        ws.send(Buffer.from(frame.data, "base64"), { binary: true }, () => done());
      } catch {
        done();
      }
    }),
  ];

  sendState();
  if (session.lastShot && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(session.lastShot, { binary: true });
    } catch {
      // closing
    }
  }

  ws.on("message", (data, isBinary) => {
    if (isBinary || session.closed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    session.noteHumanActivity();
    switch (msg.t) {
      case "ping":
        return;
      case "handback": {
        const result = session.handBack(userId, { choice: msg.choice, note: msg.note });
        if (result.ok) {
          tookControl = false;
          sendJson({ t: "handback", ok: true, delivered: result.delivered });
        } else {
          sendJson({ t: "error", error: result.error });
        }
        return;
      }
      case "close":
        void closeBrowser(session.id, `closed from the live view by ${userId}`);
        return;
      case "take":
        if (session.takeControl(userId)) tookControl = true;
        return;
      case "release":
        if (session.state === "human-control" && session.releaseControl()) tookControl = false;
        return;
      case "done":
        if (session.humanDone(userId)) tookControl = false;
        return;
      default: {
        const input = parseHumanInput(msg);
        if (input) void session.dispatchHumanInput(input);
      }
    }
  });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const off of offs.splice(0)) {
      try {
        off();
      } catch {
        // ignore
      }
    }
    if (tookControl && session.state === "human-control" && session.controllerUserId === userId) {
      session.releaseControl();
    }
  };
  ws.on("close", cleanup);
  ws.on("error", cleanup);
}
