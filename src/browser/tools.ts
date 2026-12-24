// ---------------------------------------------------------------------------
// Browser — agent tool handlers
//
// The model-facing definitions are in sdk/bridge.ts.
// The snapshot (numbered refs) is the agent's primary observation; a
// screenshot is there for when layout or images matter.
// ---------------------------------------------------------------------------

import type { EditableHandle } from "../sdk/relay-queue.js";
import { attachBrowserBoard } from "./board.js";
import { closeBrowserFor, getBrowserFor, openBrowser } from "./manager.js";
import { DEFAULT_HUMAN_TIMEOUT_MS, takeoverIdleMs, type HumanWaitOutcome } from "./browser-session.js";
import { describeHandBackForAgent } from "./handback.js";
import { normalizeBrowserUrl } from "./page-scripts.js";
import { assertBrowserUrlAllowed } from "./url-gate.js";

export interface BrowserToolContext {
  /** SDK session key (the channel/thread id). */
  ownerKey: string;
  /** Session folder; screenshots land in `<dir>/browser/`. */
  sessionDir?: string;
  /** Posts the board through the session's relay queue. */
  openEditable?: (payload: unknown) => EditableHandle;
  /** Pings the user when a human is needed. */
  notify?: (text: string) => Promise<unknown> | void;
  getUserId?: () => string | undefined;
  /** Delivers a hand-back note to this conversation when no tool call is waiting for it. */
  deliverChat?: (text: string, userId: string) => void;
}

export interface BrowserToolResult {
  text: string;
  /** Base64 JPEG for browser_screenshot. */
  image?: string;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function optNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function requireBrowser(ownerKey: string) {
  const session = getBrowserFor(ownerKey);
  if (!session) throw new Error("No browser is open in this conversation. Call browser_open first.");
  return session;
}

function where(session: { title: string; url: string }): string {
  return `${session.title || "(untitled)"} — ${session.url}`;
}

/** Run one browser tool. Throws on failure; the bridge turns that into an error result. */
export async function handleBrowserTool(
  name: string,
  input: Record<string, unknown>,
  ctx: BrowserToolContext,
): Promise<BrowserToolResult> {
  switch (name) {
    case "browser_open": {
      // Before launching, so a refused URL never costs a Chromium.
      assertBrowserUrlAllowed(normalizeBrowserUrl(str(input.url)));
      const { session, created } = await openBrowser(ctx.ownerKey);
      if (ctx.deliverChat) session.onHandBackChat = ctx.deliverChat;
      if (created && ctx.openEditable) attachBrowserBoard(session, ctx.openEditable);
      await session.navigate(str(input.url));
      return {
        text: `${created ? "Browser opened" : "Reused the open browser"} (id ${session.id}). Now at: ${where(session)}\nCall browser_snapshot to see the page.`,
      };
    }
    case "browser_navigate": {
      const session = requireBrowser(ctx.ownerKey);
      await session.navigate(str(input.url));
      return { text: `Now at: ${where(session)}` };
    }
    case "browser_snapshot":
      return { text: await requireBrowser(ctx.ownerKey).snapshot() };
    case "browser_click": {
      const session = requireBrowser(ctx.ownerKey);
      const ref = optNum(input.ref);
      const x = optNum(input.x);
      const y = optNum(input.y);
      if (ref === undefined && (x === undefined || y === undefined)) {
        throw new Error("Pass a ref, or both x and y.");
      }
      const label = await session.click(ref !== undefined ? { ref } : { x: x!, y: y! });
      return { text: `Clicked ${label}. Now at: ${where(session)}` };
    }
    case "browser_type": {
      const session = requireBrowser(ctx.ownerKey);
      const label = await session.type({
        text: str(input.text),
        ref: optNum(input.ref),
        submit: input.submit === true,
        clear: input.clear === false ? false : undefined,
      });
      return { text: `Typed ${label}. Now at: ${where(session)}` };
    }
    case "browser_screenshot": {
      const session = requireBrowser(ctx.ownerKey);
      const shot = await session.screenshot(ctx.sessionDir);
      return {
        text: `Screenshot of ${where(session)}${shot.path ? `\nSaved to ${shot.path}` : ""}`,
        image: shot.base64,
      };
    }
    case "browser_request_human": {
      const session = requireBrowser(ctx.ownerKey);
      const reason = str(input.reason) || "The agent needs a human to take over.";
      const wait = session.requestHuman(reason, DEFAULT_HUMAN_TIMEOUT_MS, input.handback_options);
      const userId = ctx.getUserId?.();
      try {
        await ctx.notify?.(
          `${userId ? `<@${userId}> ` : ""}🙋 The browser needs you: ${reason}\nUse **Live view** on the browser board to take control, then press **Hand back**.`,
        );
      } catch {
        // the board still shows it
      }
      const outcome = await wait;
      return { text: requestHumanResultText(outcome, session) };
    }
    case "browser_close": {
      const closed = await closeBrowserFor(ctx.ownerKey, "closed by the agent");
      return { text: closed ? "Browser closed." : "No browser was open." };
    }
    default:
      throw new Error(`Unknown browser tool: ${name}`);
  }
}

/** The browser_request_human tool result for a settled wait. */
export function requestHumanResultText(
  outcome: HumanWaitOutcome,
  session: { title: string; url: string },
): string {
  if (outcome.result === "done") {
    const said = outcome.auto
      ? `The user's control was released automatically after ${Math.round(takeoverIdleMs() / 60000)} minutes without input; they may not have finished.`
      : describeHandBackForAgent(outcome);
    return `${said}\nNow at: ${where(session)}\nTake a fresh browser_snapshot.`;
  }
  if (outcome.result === "closed") return "The browser was closed while waiting for the human.";
  return `No human responded within ${Math.round(DEFAULT_HUMAN_TIMEOUT_MS / 60000)} minutes. The browser is back under your control; ask the user in the channel before trying again.`;
}
