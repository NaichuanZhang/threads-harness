// One small question to Codex, outside any conversation. It picks the model.

import { tmpdir } from "node:os";
import type { Question } from "../types.js";
import { withAppServer } from "./app-server.js";

export function askCodex(question: Question): Promise<unknown> {
  return withAppServer(tmpdir(), async (codex) => {
    let answer = "";
    const finished = new Promise<void>((resolve, reject) => {
      codex.onNotification(({ method, params }) => {
        const item = params.item as { type?: string; text?: string } | undefined;
        if (method === "item/completed" && item?.type === "agentMessage") answer = item.text ?? "";
        if (method !== "turn/completed") return;
        const turn = params.turn as { status?: string; error?: { message?: string } } | undefined;
        if (turn?.status === "completed") resolve();
        else reject(new Error(turn?.error?.message ?? "Codex gave no answer"));
      });
      void codex.exited.then((reason) => reject(new Error(reason)));
      setTimeout(() => reject(new Error(`Codex did not answer within ${question.timeoutMs} ms`)), question.timeoutMs).unref();
    });
    finished.catch(() => {}); // awaited below, but it can fail before that
    const { thread } = await codex.request<{ thread: { id: string } }>("thread/start", {
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "read-only",
      baseInstructions: question.system,
      // No notes from folders. The temp folder can be inside a checkout, or in a home
      // folder that is in git, and Codex would read those above it.
      config: { project_doc_max_bytes: 0 },
    });
    await codex.request("turn/start", {
      threadId: thread.id,
      input: [{ type: "text", text: question.prompt, text_elements: [] }],
      effort: "low",
      outputSchema: { ...question.answer.schema, additionalProperties: false },
    });
    await finished;
    return JSON.parse(answer) as unknown;
  });
}
