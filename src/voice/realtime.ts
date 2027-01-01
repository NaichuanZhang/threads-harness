// A conversation with Boson's Higgs Realtime over its WebSocket. The model hears,
// decides when it is its turn, speaks, and calls tools. The protocol is OpenAI's
// Realtime API; the differences are in https://docs.boson.ai/models/higgs-realtime.

import WebSocket from "ws";
import { SAMPLE_RATE } from "./audio.js";

const URL = "wss://api.boson.ai/v1/realtime";
const MODEL = "higgs-realtime-1.5";
const TRANSCRIBER = "higgs-stt-3.1";
const START_TIMEOUT_MS = 10_000;

/** A function the model can call, in the form the API takes. */
export interface VoiceTool {
  type: "function";
  name: string;
  description: string;
  parameters: object;
}

export interface RealtimeSetup {
  instructions: string;
  tools: VoiceTool[];
}

export interface RealtimeHandlers {
  /** A piece of a spoken reply. */
  onAudio(itemId: string, pcm: Buffer): void;
  /** All of this reply has been sent. */
  onAudioDone(itemId: string): void;
  /** The person started to speak: stop talking. */
  onSpeechStarted(): void;
  /** What was said, in words. */
  onSaid(by: "user" | "assistant", text: string): void;
  /** Never throws. What it returns is given to the model. */
  onToolCall(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** The connection is gone. With a reason, a new one would fail as well. Not called after close(). */
  onEnd(reason?: string): void;
}

interface FunctionCall { type: string; call_id: string; name: string; arguments: string; executor?: string; status?: string }

interface ServerEvent {
  type: string;
  item_id?: string;
  response_id?: string;
  delta?: string;
  transcript?: string;
  response?: { id?: string; status?: string; status_details?: { error?: { message?: string } }; output?: FunctionCall[] };
  error?: { type?: string; code?: string; message?: string };
}

export class Realtime {
  /** The reply the model is giving. */
  private response: string | undefined;
  /** A reply is asked for, or on its way. Asking for another one now would cut it off. */
  private responding = false;
  /** Replies whose tools are still at work. One asked for now would not know what they found. */
  private working = 0;
  /** There are results of tools that the model has not spoken about. */
  private owesReply = false;
  private item: string | undefined;
  /** The reply that was talked over. What still arrives of it is dropped. */
  private cut: string | undefined;
  /** News that waits until the model is free. */
  private news: string[] = [];
  private noCredit = false;
  private closed = false;

  private constructor(private readonly ws: WebSocket, private readonly handlers: RealtimeHandlers) {}

  /** Connects, and resolves when the model listens. */
  static open(apiKey: string, setup: RealtimeSetup, handlers: RealtimeHandlers, url = URL): Promise<Realtime> {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` }, handshakeTimeout: START_TIMEOUT_MS });
    const realtime = new Realtime(ws, handlers);
    return new Promise((resolve, reject) => {
      let started = false;
      const fail = (reason: string) => {
        clearTimeout(timer);
        realtime.close();
        reject(new Error(reason));
      };
      const timer = setTimeout(() => fail("the voice model did not answer in time"), START_TIMEOUT_MS);
      ws.on("open", () => realtime.send({ type: "session.update", session: sessionConfig(setup) }));
      ws.on("message", (data) => {
        const event = JSON.parse(String(data)) as ServerEvent;
        if (event.type === "session.created" && !started) {
          started = true;
          clearTimeout(timer);
          resolve(realtime);
        } else if (event.type === "error" && !started) {
          fail(event.error?.message ?? "the voice model refused the session");
        } else {
          realtime.take(event);
        }
      });
      ws.on("error", (err) => {
        if (!started) fail(`the connection to the voice model failed (${err.message})`);
        else console.warn("[voice] Connection to the voice model:", err.message);
      });
      ws.on("close", (code) => {
        const reason = realtime.noCredit || code === 4429 ? "the Boson account has no credit left" : lastingReason(code);
        if (!started) fail(reason ?? `the voice model closed the connection (${code})`);
        else realtime.end(reason);
      });
    });
  }

  hear(pcm: Buffer): void {
    this.send({ type: "input_audio_buffer.append", audio: pcm.toString("base64") });
  }

  /** Only this much of the reply was heard, so the model does not refer to the rest. */
  truncate(itemId: string, heardMs: number): void {
    this.send({ type: "conversation.item.truncate", item_id: itemId, content_index: 0, audio_end_ms: Math.round(heardMs) });
  }

  /** Other tools from now on. What was said stays. */
  useTools(tools: VoiceTool[]): void {
    this.send({ type: "session.update", session: { type: "realtime", tools } });
  }

  /** Something the person did not say, for the model to speak about when it is quiet. */
  tell(text: string): void {
    this.news.push(text);
    this.askForReply();
  }

  close(): void {
    this.closed = true;
    this.ws.close();
  }

  private end(reason?: string): void {
    if (this.closed) return;
    this.close();
    this.handlers.onEnd(reason);
  }

  private send(event: object): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }

  /** Have the model speak about what tools found and about news, once it is free. */
  private askForReply(): void {
    if (this.responding || this.working > 0 || (!this.owesReply && this.news.length === 0)) return;
    const text = this.news.splice(0).join("\n\n");
    if (text) this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
    this.owesReply = false;
    this.responding = true;
    // Refused while the person speaks. The answer to them then takes all of it into account.
    this.send({ type: "response.create" });
  }

  private async runTools(calls: FunctionCall[]): Promise<void> {
    this.working++;
    await Promise.all(calls.map((call) => this.runTool(call)));
    this.working--;
    this.owesReply = true;
    if (!this.closed) this.askForReply();
  }

  private async runTool({ call_id, name, arguments: json }: FunctionCall): Promise<void> {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(json || "{}");
    } catch {
      // The tool says what it misses.
    }
    const result = await this.handlers.onToolCall(name, args);
    if (this.closed) return;
    this.send({ type: "conversation.item.create", item: { type: "function_call_output", call_id, output: JSON.stringify(result) } });
  }

  private take(event: ServerEvent): void {
    if (this.closed) return;
    switch (event.type) {
      case "response.created":
        this.response = event.response?.id;
        this.responding = true;
        break;
      case "response.output_audio.delta":
        if (event.response_id !== this.cut && event.item_id && event.delta) {
          this.item = event.item_id;
          this.handlers.onAudio(event.item_id, Buffer.from(event.delta, "base64"));
        }
        break;
      case "response.output_audio.done":
        if (event.item_id) this.handlers.onAudioDone(event.item_id);
        break;
      case "response.output_audio_transcript.done":
        if (event.transcript) this.handlers.onSaid("assistant", event.transcript);
        break;
      case "conversation.item.input_audio_transcription.completed":
        if (event.transcript) this.handlers.onSaid("user", event.transcript);
        break;
      case "response.done": {
        this.response = undefined;
        this.responding = false;
        // A reply that failed half way has no other end.
        if (this.item) this.handlers.onAudioDone(this.item);
        if (event.response?.status === "failed") {
          console.warn(`[voice] A reply failed: ${event.response.status_details?.error?.message ?? "no reason given"}`);
        }
        const calls = (event.response?.output ?? []).filter(
          (item) => item.type === "function_call" && item.executor !== "server" && item.status !== "incomplete",
        );
        if (calls.length > 0) void this.runTools(calls);
        this.askForReply();
        break;
      }
      case "input_audio_buffer.speech_started":
        this.cut = this.response;
        this.handlers.onSpeechStarted();
        break;
      case "error":
        if (event.error?.type === "insufficient_quota") this.noCredit = true;
        if (event.error?.code !== "user_speech_in_progress") { // see askForReply()
          console.warn(`[voice] Error from the voice model: ${event.error?.code ?? event.error?.type}: ${event.error?.message}`);
        }
        // Perhaps it refused to reply. A reply that has begun ends with response.done.
        if (!this.response) {
          this.responding = false;
          this.askForReply();
        }
        break;
    }
  }
}

function sessionConfig({ instructions, tools }: RealtimeSetup): object {
  const format = { type: "audio/pcm", rate: SAMPLE_RATE };
  return {
    model: MODEL,
    instructions,
    tools,
    output_modalities: ["audio"],
    audio: {
      input: { format, turn_detection: { type: "server_vad" }, transcription: { model: TRANSCRIBER } },
      output: { format },
    },
  };
}

/** Why the next connection would end like this one. A session also ends after an hour, or five minutes of silence. */
function lastingReason(code: number): string | undefined {
  if (code === 3000) return "Boson did not accept the API key";
  if (code === 1013) return "too many calls at once";
  return undefined;
}
