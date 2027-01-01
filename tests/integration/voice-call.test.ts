// A whole call: sound in, the model's connection, sound out. Only Discord's voice
// server (helpers/fake-voice.ts) and Boson are stand-ins.
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { FakeConnection, packetsOf, peak, tone } from "../helpers/fake-voice.js";

const PERSON = "100000000000000001";
let connection: FakeConnection;
let url = "";

vi.mock("@discordjs/voice", async (original) => ({ ...(await original<object>()), joinVoiceChannel: () => connection }));
vi.mock("../../src/voice/realtime.js", async (original) => {
  const { Realtime } = await original<typeof import("../../src/voice/realtime.js")>();
  return { Realtime: { open: (...[key, setup, on]: Parameters<typeof Realtime.open>) => Realtime.open(key, setup, on, url) } };
});
const { startCall, callIn, endAllCalls } = await import("../../src/voice/call.js");

// npm leaves @discordjs/voice out on an older Node. The codec runs on any.
const hasVoice = await import("@discordjs/voice").then(() => true, () => false);
const { default: Opus } = await import("opusscript");

/** Discord's side of the codec: 48 kHz stereo. Its memory has to be given back. */
function withCodec<T>(use: (codec: { encode(frame: Buffer): Buffer; decode(packet: Buffer): Buffer }) => T): T {
  const codec = new Opus(48_000, 2);
  try {
    return use({ encode: (frame) => codec.encode(frame, 960), decode: (packet) => codec.decode(packet) });
  } finally {
    codec.delete();
  }
}

describe.skipIf(!hasVoice)("a voice call", () => {
  /** Each connection the bot made to the model: what it sent, and how to answer. */
  const sessions: Array<{ socket: WebSocket; seen: any[] }> = [];
  let server: WebSocketServer;
  const onOver = vi.fn();
  /** When each reply began that was heard, and that the person speaks. */
  let told: (number | "speaks")[] = [];
  const say = (event: object) => sessions.at(-1)!.socket.send(JSON.stringify(event));
  /** The PCM a session of the model was sent. */
  const heard = (session = sessions.at(-1)!) =>
    Buffer.concat(session.seen.filter((e) => e.type === "input_audio_buffer.append").map((e) => Buffer.from(e.audio, "base64")));
  const speech = (ms: number) => withCodec((codec) => packetsOf(tone(ms), codec));
  const reply = (id: string, ms: number) => {
    say({ type: "response.created", response: { id } });
    say({ type: "response.output_audio.delta", response_id: id, item_id: `item-${id}`, delta: tone(ms, { rate: 24_000, channels: 1 }).toString("base64") });
  };
  const finish = (id: string) => {
    say({ type: "response.output_audio.done", item_id: `item-${id}` });
    say({ type: "response.done", response: { id, status: "completed" } });
  };
  const loudOnes = () => withCodec((codec) => connection.played.filter((packet) => peak(codec.decode(packet)) > 1_000).length);

  beforeEach(async () => {
    vi.clearAllMocks();
    sessions.length = 0;
    told = [];
    connection = new FakeConnection();
    server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    server.on("connection", (socket) => {
      const seen: any[] = [];
      sessions.push({ socket, seen });
      socket.on("message", (data) => {
        const event = JSON.parse(String(data));
        seen.push(event);
        if (event.type === "session.update") socket.send(JSON.stringify({ type: "session.created" }));
      });
    });
  });
  afterEach(() => {
    endAllCalls();
    for (const client of server.clients) client.terminate();
    server.close();
  });

  const call = () => startCall({
    channel: { id: "voice", guild: { id: "guild" } } as never,
    userId: PERSON, apiKey: "key", prepare: async () => ({ instructions: "Help.", tools: [] }), onToolCall: async () => ({}), onOver,
    onSpeechStarted: () => void told.push("speaks"), onHeard: (since) => void told.push(since),
  });

  it("hears the person, then the silence after them, and plays the reply", async () => {
    await call();
    expect(connection.listening[0].userId).toBe(PERSON);
    const [good, ...rest] = speech(300);
    await connection.say([good, Buffer.from([0xff]), ...rest]); // one broken packet costs nothing else
    await vi.waitFor(() => expect(heard().length).toBeGreaterThanOrEqual((300 + 2_000) * 48), { timeout: 4_000 });
    expect(peak(heard().subarray(0, 300 * 48))).toBeGreaterThan(4_000);
    expect(peak(heard().subarray(-1_000 * 48))).toBe(0);

    reply("r1", 600);
    finish("r1");
    await vi.waitFor(() => expect(loudOnes()).toBeGreaterThanOrEqual(29), { timeout: 4_000 });
    await new Promise((r) => setTimeout(r, 200));
    expect(loudOnes()).toBeLessThanOrEqual(32);
  });

  it("stops when it is talked over, and tells the model how much was heard", async () => {
    await call();
    reply("r1", 5_000);
    await vi.waitFor(() => expect(loudOnes()).toBeGreaterThanOrEqual(20), { timeout: 4_000 });
    say({ type: "input_audio_buffer.speech_started" });
    const cut = await vi.waitFor(() => {
      const event = sessions[0].seen.find((e) => e.type === "conversation.item.truncate");
      expect(event).toMatchObject({ item_id: "item-r1" });
      return event;
    });
    const played = loudOnes();
    expect(Math.abs(cut.audio_end_ms - played * 20)).toBeLessThanOrEqual(100);
    await new Promise((r) => setTimeout(r, 300));
    expect(loudOnes()).toBeLessThanOrEqual(played + 1);

    reply("r2", 200); // the next one is played
    finish("r2");
    await vi.waitFor(() => expect(loudOnes()).toBeGreaterThanOrEqual(played + 9), { timeout: 4_000 });
  });

  it("says what was heard before it says that the person answers", async () => {
    const start = Date.now();
    await call();
    const speaks = () => say({ type: "input_audio_buffer.speech_started" });
    reply("r1", 5_000);
    await vi.waitFor(() => expect(loudOnes()).toBeGreaterThanOrEqual(5), { timeout: 4_000 });
    speaks(); // no more than its first word was out
    await vi.waitFor(() => expect(told).toEqual(["speaks"]));

    reply("r2", 200);
    finish("r2");
    await vi.waitFor(() => expect(told).toHaveLength(2), { timeout: 4_000 });
    speaks();
    await vi.waitFor(() => expect(told).toEqual(["speaks", expect.any(Number), "speaks"]));
    expect(told[1]).toBeGreaterThan(start);

    reply("r3", 5_000);
    const before = loudOnes();
    await vi.waitFor(() => expect(loudOnes()).toBeGreaterThanOrEqual(before + 90), { timeout: 4_000 });
    speaks(); // "yes", over its last words
    await vi.waitFor(() => expect(told.slice(3)).toEqual([expect.any(Number), "speaks"]));
  });

  it("stays when the model hangs up after a silence, and goes on where it was", async () => {
    await call();
    say({ type: "conversation.item.input_audio_transcription.completed", transcript: "My cat is called Tom." });
    await new Promise((r) => setTimeout(r, 50));
    sessions[0].socket.close(1000);
    await new Promise((r) => setTimeout(r, 100));
    expect(callIn("guild")).toBeDefined();
    expect(sessions).toHaveLength(1);

    await connection.say(speech(200));
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(sessions[1].seen[0].session.instructions).toContain("They: My cat is called Tom.");
    await vi.waitFor(() => expect(heard().length).toBeGreaterThanOrEqual(200 * 48)); // from the first word on
    expect(peak(heard().subarray(0, 100 * 48))).toBeGreaterThan(4_000);
    expect(onOver).not.toHaveBeenCalled();
  });

  it("connects again for news", async () => {
    const one = await call();
    sessions[0].socket.close(1000);
    await new Promise((r) => setTimeout(r, 100));
    one.tell("The shed is blue.");
    await vi.waitFor(() => expect(sessions[1]?.seen.at(-1)?.type).toBe("response.create"));
    expect(sessions[1].seen.at(-2).item.content[0].text).toBe("The shed is blue.");
  });

  it("listens again when the incoming sound breaks off", async () => {
    await call();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    connection.listening[0].stream.destroy(new Error("could not decrypt"));
    await vi.waitFor(() => expect(connection.listening).toHaveLength(2));
    await connection.say(speech(100));
    await vi.waitFor(() => expect(heard().length).toBeGreaterThan(0));
    log.mockRestore();
  });

  it("is over, once and with a reason, when somebody disconnects the bot or the credit is used up", async () => {
    await call();
    connection.destroy();
    expect(onOver.mock.calls).toEqual([[expect.stringContaining("disconnected")]]);
    expect(callIn("guild")).toBeUndefined();

    connection = new FakeConnection();
    await call();
    sessions.at(-1)!.socket.close(4429);
    await vi.waitFor(() => expect(onOver).toHaveBeenCalledTimes(2));
    expect(onOver.mock.calls[1][0]).toContain("credit");
    expect(connection.state.status).toBe("destroyed");
  });

  it("gives the codec's memory back, so that the bot can take calls for weeks", async () => {
    const [late] = speech(20);
    for (let i = 0; i < 40; i++) {
      connection = new FakeConnection();
      await call();
      connection.destroy();
      connection.listening[0].stream.push(late); // still on its way when the call ended
    }
    connection = new FakeConnection();
    await call();
    await connection.say(speech(200));
    await vi.waitFor(() => expect(heard().length).toBeGreaterThanOrEqual(200 * 48));
    expect(peak(heard().subarray(0, 200 * 48))).toBeGreaterThan(4_000);
  });
});
