// One small question to Claude: a Messages API call with one forced tool, so a
// chatty or off-format reply cannot be mistaken for the answer. On a cloud account
// only the CLI can ask, in its own way.

import type Anthropic from "@anthropic-ai/sdk";
import type { Question } from "../types.js";
import { claudeAuth, hasDirectApi } from "./auth.js";
import { askClaudeCli } from "./cli.js";
import { anthropicClient } from "./client.js";

export type MessagesClient = Pick<Anthropic, "messages">;

export async function askClaude(question: Question, client?: MessagesClient): Promise<unknown> {
  if (!client && !hasDirectApi() && claudeAuth() === "cloud") return askClaudeCli(question);
  const { name, description, schema } = question.answer;
  const res = await (client ?? anthropicClient).messages.create(
    {
      model: question.model ?? "",
      max_tokens: question.maxTokens,
      system: question.system,
      tools: [{ name, description, input_schema: schema }],
      tool_choice: { type: "tool", name },
      messages: [{ role: "user", content: question.prompt }],
    },
    { timeout: question.timeoutMs, maxRetries: question.maxRetries },
  );
  const block = res.content.find((c) => c.type === "tool_use");
  if (!block || block.type !== "tool_use") throw new Error(`no tool call from the model (${name})`);
  return block.input;
}
