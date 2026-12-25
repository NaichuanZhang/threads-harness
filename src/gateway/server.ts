import express from "express";
import { createServer, type Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { PROJECT_ROOT } from "../shared/paths.js";
import { createApiRouter } from "./api.js";
import { closeBrowserViewers, createBrowserViewRouter, handleBrowserUpgrade } from "./browser-view.js";
import type { CronService } from "../cron/service.js";
import type { SkillService } from "../skills/service.js";
import { isGatewayRequestAllowed } from "../shared/access.js";

// ---------------------------------------------------------------------------
// WebSocket client tracking
// ---------------------------------------------------------------------------

const wsClients = new Set<WebSocket>();

/**
 * Broadcast a JSON message to all connected WebSocket clients.
 * Used by the message handler to stream real-time logs to the dashboard.
 */
export function broadcastLog(data: { type: string; [key: string]: any }): void {
  const payload = JSON.stringify(data);
  for (const client of wsClients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

// ---------------------------------------------------------------------------
// Gateway server
// ---------------------------------------------------------------------------

/** Only this machine can connect unless the operator says otherwise. */
export const DEFAULT_GATEWAY_HOST = "127.0.0.1";

export function startGateway(opts: {
  port: number;
  /** Address to listen on (GATEWAY_HOST). */
  host?: string;
  token: string;
  cronService: CronService;
  skillService: SkillService;
  discordClient?: any;
}): { close: () => void; server: Server } {
  const { port, host = DEFAULT_GATEWAY_HOST, token, cronService, skillService, discordClient } = opts;

  const app = express();

  // ---------- Auth middleware for /api/* ----------
  // The API can edit the soul, skills, cron jobs and memory, so it is as
  // powerful as the bot itself. Callers on this machine are trusted; anyone
  // else needs GATEWAY_TOKEN. /api/health stays open for monitors.
  app.use("/api", (req, res, next) => {
    if (req.path === "/health") return next();
    const allowed = isGatewayRequestAllowed({
      remoteAddress: req.socket.remoteAddress,
      headers: req.headers,
      queryToken: typeof req.query.token === "string" ? req.query.token : undefined,
      expectedToken: token,
    });
    if (allowed) return next();
    res.status(401).json({ error: "unauthorized" });
  });

  // ---------- JSON body parser ----------
  app.use(express.json());

  // ---------- API routes ----------
  const apiRouter = createApiRouter({ cronService, skillService, discordClient });
  app.use("/api", apiRouter);

  // ---------- Live browser viewer (token-gated; before the SPA fallback) ----------
  app.use(createBrowserViewRouter());

  // ---------- Static files for dashboard SPA ----------
  const uiDistPath = join(PROJECT_ROOT, "dist", "ui");
  if (existsSync(uiDistPath)) {
    app.use(express.static(uiDistPath));

    // SPA fallback: serve index.html for any non-API, non-file route
    app.get("*", (_req, res) => {
      const indexPath = join(uiDistPath, "index.html");
      if (existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).json({ error: "UI not built" });
      }
    });
  }

  // ---------- HTTP server ----------
  const server = createServer(app);

  // ---------- WebSocket server: logs ----------
  const wssLogs = new WebSocketServer({ noServer: true });

  wssLogs.on("connection", (ws) => {
    wsClients.add(ws);
    console.log(`[gateway] WebSocket logs client connected, total: ${wsClients.size}`);

    ws.on("close", () => {
      wsClients.delete(ws);
      console.log(`[gateway] WebSocket logs client disconnected, total: ${wsClients.size}`);
    });

    ws.on("error", (err) => {
      console.error("[gateway] WebSocket logs error:", err.message);
      wsClients.delete(ws);
    });
  });

  // ---------- HTTP upgrade handling (route WS by path) ----------
  server.on("upgrade", (request, socket, head) => {
    // Runs before any access check, so nothing a stranger sends may throw here:
    // an uncaught error stops the bot. The Host header is not needed to route.
    socket.on("error", () => socket.destroy());
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      socket.destroy();
      return;
    }
    const pathname = url.pathname;

    if (pathname === "/ws/logs") {
      // The log stream carries message content, so it needs the same gate as the API.
      const allowed = isGatewayRequestAllowed({
        remoteAddress: request.socket.remoteAddress,
        headers: request.headers,
        queryToken: url.searchParams.get("token"),
        expectedToken: token,
      });
      if (!allowed) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wssLogs.handleUpgrade(request, socket, head, (ws) => {
        wssLogs.emit("connection", ws, request);
      });
    } else if (handleBrowserUpgrade(request, socket, head)) {
      // handled (or rejected) by the browser viewer
    } else {
      socket.destroy();
    }
  });

  // ---------- Listen ----------
  server.listen(port, host, () => {
    console.log(`[gateway] Server listening on ${host}:${port}`);
  });

  // ---------- Close function ----------
  return {
    server,
    close: () => {
      console.log("[gateway] Shutting down...");
      // Close all WebSocket connections
      for (const client of wsClients) {
        client.close(1001, "Server shutting down");
      }
      wsClients.clear();
      wssLogs.close();
      closeBrowserViewers();
      server.close();
      console.log("[gateway] Shut down complete");
    },
  };
}
