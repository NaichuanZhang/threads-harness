// How many tokens a conversation fills, from what its replies used.

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

type Usage = Record<string, unknown>;

const PARTS = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"] as const;

/** Undefined for an error that the CLI words as a reply, which used nothing. */
function totalOf(usage: Usage | undefined): number | undefined {
  const parts = PARTS.map((part) => usage?.[part]).filter((tokens) => typeof tokens === "number");
  return parts.reduce((sum, tokens) => sum + tokens, 0) || undefined;
}

const known = (usage: Usage | null | undefined): Usage => Object.fromEntries(Object.entries(usage ?? {}).filter(([, value]) => value != null));

/**
 * The CLI passes a streamed reply on before its end, and only the end has all of the
 * usage: LiteLLM, for one, leaves out at the start what came from the cache. So the
 * stream counts, and a reply itself only when it was not streamed.
 */
export class ConversationSize {
  /** As of the last reply of the main agent. */
  tokens: number | undefined;
  private streamed: { id: string; usage: Usage } | undefined;

  /** True when a reply has just told it. */
  read(message: SDKMessage): boolean {
    if (message.type === "stream_event" && message.parent_tool_use_id == null) return this.readStream(message.event);
    if (message.type !== "assistant" || message.parent_tool_use_id != null) return false;
    const { id, usage } = message.message ?? {};
    return this.streamed && this.streamed.id === id ? false : this.keep(known(usage as unknown as Usage));
  }

  private readStream(event: Extract<SDKMessage, { type: "stream_event" }>["event"]): boolean {
    if (event.type === "message_start") {
      this.streamed = { id: event.message.id, usage: known(event.message.usage as unknown as Usage) };
      return false;
    }
    if (event.type !== "message_delta" || !this.streamed) return false;
    return this.keep({ ...this.streamed.usage, ...known(event.usage as unknown as Usage) });
  }

  private keep(usage: Usage): boolean {
    const tokens = totalOf(usage);
    this.tokens = tokens ?? this.tokens;
    return tokens !== undefined;
  }
}
