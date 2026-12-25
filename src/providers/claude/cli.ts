// ---------------------------------------------------------------------------
// One small question through the Claude CLI
//
// Only the CLI knows how to sign in to a cloud provider. It is started for one
// question, with no tools, no project files and no transcript.
// ---------------------------------------------------------------------------

import { tmpdir } from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Question } from "../types.js";
import { buildClaudeEnv } from "./env.js";

/** Starting the CLI takes a second or more on a small machine. */
const START_ALLOWANCE_MS = 6000;

async function withTimeout<T>(ms: number, work: (abort: AbortController) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the Claude CLI did not answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work(abort), expired]);
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

/** Ask one question and get an answer in the given shape. Throws on anything else. */
export function askClaudeCli(question: Question): Promise<unknown> {
  return withTimeout(question.timeoutMs + START_ALLOWANCE_MS, async (abort) => {
    const stream = query({
      prompt: question.prompt,
      options: {
        abortController: abort,
        cwd: tmpdir(),
        env: buildClaudeEnv({ overrides: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } }),
        tools: [],
        settingSources: [],
        persistSession: false,
        model: question.model,
        systemPrompt: question.system,
        effort: "low",
        outputFormat: { type: "json_schema", schema: question.answer.schema },
      },
    });
    for await (const message of stream) {
      if (message.type !== "result") continue;
      if (message.subtype === "success" && !message.is_error && message.structured_output !== undefined) {
        return message.structured_output;
      }
      const detail = message.subtype === "success" ? message.result : message.errors.join("; ");
      throw new Error(`the Claude CLI gave no usable answer: ${detail.slice(0, 200) || message.subtype}`);
    }
    throw new Error("the Claude CLI ended without an answer");
  });
}
