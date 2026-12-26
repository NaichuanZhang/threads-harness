// Stands in for the Messages API, so a test can run the real Claude CLI and see
// what it sends.
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface MessagesRequest {
  system: Array<{ text: string; cache_control?: { ttl?: string } }>;
  messages: Array<{ role: string; content: unknown }>;
  tools: Array<{ name: string }>;
}

/** What the model answers: text, or a tool it wants to use. */
export type Answer = { text: string } | { tool: string; input: object };

/** One streamed reply. */
function stream(res: http.ServerResponse, answer: Answer): void {
  const [content, delta, stop_reason] =
    "text" in answer
      ? [{ type: "text", text: "" }, { type: "text_delta", text: answer.text }, "end_turn"]
      : [
          { type: "tool_use", id: "toolu_1", name: answer.tool, input: {} },
          { type: "input_json_delta", partial_json: JSON.stringify(answer.input) },
          "tool_use",
        ];
  const message = { id: "msg_1", type: "message", role: "assistant", model: "stand-in", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: content },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}

/** `answer` gets each request as sent, and says what the model does with it. */
export function messagesApi(answer: (body: string) => Answer | Promise<Answer>) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages?")) return void res.writeHead(404).end("{}");
      stream(res, await answer(body));
    });
  });
  return {
    listen: () => new Promise<void>((ready) => void server.listen(0, "127.0.0.1", ready)),
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => void server.close(),
  };
}

/** Nothing from the developer's own environment may send the CLI to a real service or change what it loads. */
export function dropOwnEnvironment(): void {
  for (const name of Object.keys(process.env)) {
    if (/^(ANTHROPIC|AWS|CLAUDE|LOCAL_LLM|ROUTER|SDK)|_PROXY$|PROMPT_CACHING/i.test(name)) delete process.env[name];
  }
}
