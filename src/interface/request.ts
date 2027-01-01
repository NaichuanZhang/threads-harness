// What all requests of apps have in common: who asks, checks, and the answer to a refusal.

import { z } from "zod";
import type { App, AppNeed } from "../shared/apps.js";
import { getAppConfig } from "../shared/config.js";

export interface AppRequest {
  method: string;
  /** What comes after /v0/. */
  path: readonly string[];
  /** What comes after the question mark. */
  query?: URLSearchParams;
  /** The TH-App header. */
  app: string | undefined;
  body: () => Promise<unknown>;
}

export interface AppReply {
  status: number;
  body: unknown;
}

/** Ends a request with this status and reason. `more` goes into the answer beside it. */
export class Refusal extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 410 | 502 | 503, reason: string, readonly more: object = {}) {
    super(reason);
  }
}

export function checked<T>(schema: z.ZodType<T>, input: unknown): T {
  const { data, error } = schema.safeParse(input);
  if (error) throw new Refusal(400, z.prettifyError(error));
  return data as T;
}

/** The app's entry, while it may do this at all. */
export function appWith(name: string, need: AppNeed): App | undefined {
  const { apps } = getAppConfig();
  const app = Object.hasOwn(apps, name) ? apps[name] : undefined;
  return app?.needs.includes(need) ? app : undefined;
}

/** The same for a request. Ends it when the app may not. */
export function requireApp(name: string, need: AppNeed): App {
  const app = appWith(name, need);
  if (app) return app;
  const isKnown = Object.hasOwn(getAppConfig().apps, name);
  throw new Refusal(403, isKnown ? `the app "${name}" does not have the need "${need}"` : `there is no app "${name}" in data/config.json`);
}

const PLACE = /^discord:(\d{15,22})$/;

export const placeSchema = z.string().regex(PLACE, 'must be "discord:" and an id');
export const placeOf = (id: string): string => `discord:${id}`;
export const idOf = (place: string): string => PLACE.exec(place)?.[1] ?? "";

/** The id in an address such as /v0/places/discord:123. */
export function placeInPath(part: string): string {
  const id = idOf(part);
  if (!id) throw new Refusal(400, 'a place is "discord:" and an id');
  return id;
}

export const time = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
