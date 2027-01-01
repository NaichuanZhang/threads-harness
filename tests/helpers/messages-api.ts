// Stands in for the Messages API, so a test can run the real Claude CLI and see
// what it sends.
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface MessagesRequest {
  model: string;
  /** Absent for a question that is answered in one piece. */
  stream?: boolean;
  output_config?: { effort?: string };
  system: Array<{ text: string; cache_control?: { ttl?: string } }>;
  messages: Array<{ role: string; content: unknown }>;
  tools: Array<{ name: string }>;
}

/**
 * What the model answers: text, or a tool it wants to use. `tokens`: the size it says
 * the request had. `late`: only at the end of the reply, as LiteLLM does with cached ones.
 * `refuse`: no answer but this status. The CLI tries again after 500 and more.
 */
export type Answer = { refuse: number; message?: string } | Said;
type Said = ({ text: string } | { tool: string; input: object }) & { tokens?: number; late?: boolean };

const usage = { input_tokens: 1, output_tokens: 1 };
const reply = { type: "message", role: "assistant", model: "stand-in", stop_sequence: null, usage };

/** Every reply has ids of its own: the CLI takes two with the same one for parts of one reply. */
const newId = (kind: "msg" | "toolu"): string => `${kind}_${randomUUID().replaceAll("-", "")}`;

/** One streamed reply. */
function stream(res: http.ServerResponse, answer: Said): void {
  const [content, delta, stop_reason] =
    "text" in answer
      ? [{ type: "text", text: "" }, { type: "text_delta", text: answer.text }, "end_turn"]
      : [
          { type: "tool_use", id: newId("toolu"), name: answer.tool, input: {} },
          { type: "input_json_delta", partial_json: JSON.stringify(answer.input) },
          "tool_use",
        ];
  const tokens = answer.tokens ?? usage.input_tokens;
  const [atStart, atEnd] = answer.late
    ? [usage, { ...usage, cache_read_input_tokens: tokens - usage.input_tokens }]
    : [{ ...usage, input_tokens: tokens }, { output_tokens: 1 }];
  const message = { ...reply, id: newId("msg"), content: [], stop_reason: null, usage: atStart };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: content },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: atEnd },
    { type: "message_stop" },
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}

/** The CLI asks about a model with a tiny request before it changes to it. */
function answerProbe(res: http.ServerResponse, isKnown: boolean, model: string): void {
  res.writeHead(isKnown ? 200 : 404, { "content-type": "application/json" });
  const error = { type: "not_found_error", message: `model: ${model}` };
  res.end(JSON.stringify(isKnown ? { ...reply, id: newId("msg"), content: [{ type: "text", text: "ok" }], stop_reason: "max_tokens" } : { type: "error", error }));
}

/**
 * `answer` gets each request as sent, and says what the model does with it. `knows`
 * says which models there are, for the CLI's question before it changes to one. `at`:
 * the path it is under, and the only bearer token it takes.
 */
export function messagesApi(
  answer: (body: string) => Answer | Promise<Answer>,
  knows: (model: string) => boolean = () => true,
  at: { path?: string; token?: string } = {},
) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      if (at.token && req.headers.authorization !== `Bearer ${at.token}`) return void res.writeHead(401).end("{}");
      if (req.method !== "POST" || !req.url?.startsWith(`${at.path ?? ""}/v1/messages?`)) return void res.writeHead(404).end("{}");
      const { model, stream: isStreamed } = JSON.parse(body) as MessagesRequest;
      if (!isStreamed) return answerProbe(res, knows(model), model);
      const said = await answer(body);
      if (!("refuse" in said)) return stream(res, said);
      res.writeHead(said.refuse, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: said.refuse < 500 ? { type: "invalid_request_error", message: said.message ?? "Your credit balance is too low" } : { type: "overloaded_error", message: "Overloaded" } }));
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
