// One small question to Claude: a Messages API call with one forced tool, so a
// chatty or off-format reply cannot be mistaken for the answer.

import type Anthropic from "@anthropic-ai/sdk";
import type { Question } from "../types.js";
import { anthropicClient } from "./client.js";

export type MessagesClient = Pick<Anthropic, "messages">;

export async function askClaude(question: Question, client: MessagesClient = anthropicClient): Promise<unknown> {
  const { name, description, schema } = question.answer;
  const res = await client.messages.create(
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
