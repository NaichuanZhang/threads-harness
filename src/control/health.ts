// ---------------------------------------------------------------------------
// Bot health, as reported to the watchdog daemon over the control socket
// ---------------------------------------------------------------------------

import type { Router, Request, Response } from "express";
import { getDb } from "../db/index.js";

let _discordClient: any = null;
let _servicesReady = false;

export function setHealthDiscordClient(client: any): void {
  _discordClient = client;
}

export function setServicesReady(ready: boolean): void {
  _servicesReady = ready;
}

export type Health = { status: "ok" } | { status: "unhealthy"; reasons: string[] };

/** Healthy = SQLite answers, Discord is connected, every service initialized. Never throws. */
export function getHealth(): Health {
  const reasons: string[] = [];
  try {
    getDb().prepare("SELECT 1").get();
  } catch {
    reasons.push("database not responding");
  }
  if (_discordClient?.ws?.status !== 0) reasons.push("discord not connected");
  if (!_servicesReady) reasons.push("services not initialized");
  return reasons.length === 0 ? { status: "ok" } : { status: "unhealthy", reasons };
}

export function registerHealthRoute(router: Router): void {
  router.get("/health", (_req: Request, res: Response) => {
    const health = getHealth();
    res.status(health.status === "ok" ? 200 : 503).json(health);
  });
}
