// Voice calls: the sound in and out, and the conversation with the realtime model.

import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { FRAME_BYTES, Reply, SilenceFiller } from "../../src/voice/audio.js";
import { Realtime, type RealtimeHandlers } from "../../src/voice/realtime.js";

describe("silence after speech", () => {
  it("comes once the person is quiet, and stops after two seconds", () => {
    const filler = new SilenceFiller();
    expect(filler.due(0)).toBeNull();
    filler.heard(1000);
    expect(filler.due(1050)).toBeNull();
    let bytes = 0;
    for (let now = 1050; now < 10_000; now += 50) bytes += filler.due(now)?.length ?? 0;
    expect(bytes).toBe(100 * FRAME_BYTES);
    filler.heard(10_000);
    expect(filler.due(10_100)?.length).toBe(5 * FRAME_BYTES);
  });
});

describe("a reply", () => {
  const read = async (reply: Reply) => {
    const packets: Buffer[] = [];
    for await (const packet of reply) packets.push(packet);
    return packets;
  };

  it("is cut into whole frames, the last one filled up", async () => {
    const reply = new Reply("item", (frame) => frame);
    reply.add(Buffer.alloc(FRAME_BYTES + 10, 1));
    reply.finish();
    const packets = await read(reply);
    expect(packets.map((p) => p.length)).toEqual([FRAME_BYTES, FRAME_BYTES]);
    expect(packets[1].subarray(10).every((byte) => byte === 0)).toBe(true);
  });

  it("does not count the holes as heard", () => {
    const reply = new Reply("item", (frame) => frame);
    reply.read(); // nothing there yet
    const holes = 200 - reply.heardMs(200);
    expect(holes).toBeGreaterThan(0);
    expect(holes % 20).toBe(0);
    expect(reply.heardMs(0)).toBe(0);
  });
});

describe("the realtime model", () => {
  let server: WebSocketServer | undefined;
  afterEach(() => {
    for (const client of server?.clients ?? []) client.terminate();
    server?.close();
  });

  async function model(onMessage: (event: any, socket: WebSocket) => void) {
    server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const seen: any[] = [];
    let socket: WebSocket | undefined;
    server.on("connection", (client) => {
      socket = client;
      client.on("message", (data) => {
        const event = JSON.parse(String(data));
        seen.push(event);
        onMessage(event, client);
      });
    });
    return {
      url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
      seen,
      say: (event: object) => socket!.send(JSON.stringify(event)),
      hangUp: (code: number) => socket!.close(code),
    };
  }
  const setup = { instructions: "Help.", tools: [{ type: "function" as const, name: "look", description: "Look", parameters: {} }] };
  const accept = (event: any, socket: WebSocket) => {
    if (event.type === "session.update") socket.send(JSON.stringify({ type: "session.created" }));
  };
  const handlers = () =>
    ({ onAudio: vi.fn(), onAudioDone: vi.fn(), onSpeechStarted: vi.fn(), onSaid: vi.fn(), onToolCall: vi.fn(async (): Promise<unknown> => ({ seen: 1 })), onEnd: vi.fn() }) satisfies RealtimeHandlers;
  const delta = (response: string, item: string) => ({
    type: "response.output_audio.delta", response_id: response, item_id: item, delta: Buffer.from("ab").toString("base64"),
  });

  it("drops what still comes of a reply that was talked over", async () => {
    const fake = await model(accept);
    const on = handlers();
    const realtime = await Realtime.open("key", setup, on, fake.url);
    fake.say({ type: "response.created", response: { id: "r1" } });
    fake.say(delta("r1", "i1"));
    fake.say({ type: "input_audio_buffer.speech_started" });
    fake.say(delta("r1", "i1"));
    fake.say({ type: "response.created", response: { id: "r2" } });
    fake.say(delta("r2", "i2"));
    await vi.waitFor(() => expect(on.onAudio).toHaveBeenCalledTimes(2));
    expect(on.onAudio.mock.calls.map(([item]) => item)).toEqual(["i1", "i2"]);
    expect(on.onSpeechStarted).toHaveBeenCalledOnce();
    realtime.truncate("i1", 41.6);
    await vi.waitFor(() => expect(fake.seen.at(-1)).toMatchObject({ item_id: "i1", audio_end_ms: 42 }));
    realtime.close();
  });

  it("ends a reply that failed half way", async () => {
    const fake = await model(accept);
    const on = handlers();
    const realtime = await Realtime.open("key", setup, on, fake.url);
    fake.say(delta("r1", "i1"));
    fake.say({ type: "response.done", response: { status: "failed" } });
    await vi.waitFor(() => expect(on.onAudioDone).toHaveBeenCalledWith("i1"));
    realtime.close();
  });

  it("ends with a reason only when a new connection would fail as well, and silently after close()", async () => {
    const fake = await model(accept);
    const idle = handlers();
    await Realtime.open("key", setup, idle, fake.url);
    fake.hangUp(1000);
    await vi.waitFor(() => expect(idle.onEnd).toHaveBeenCalledWith(undefined));

    const broke = handlers();
    await Realtime.open("key", setup, broke, fake.url);
    fake.hangUp(4429);
    await vi.waitFor(() => expect(broke.onEnd).toHaveBeenCalledWith(expect.stringContaining("credit")));

    const quiet = handlers();
    (await Realtime.open("key", setup, quiet, fake.url)).close();
    await new Promise((r) => setTimeout(r, 50));
    expect(quiet.onEnd).not.toHaveBeenCalled();
  });

  it("runs the tools that are its own, and gives back what they return", async () => {
    const fake = await model(accept);
    const on = handlers();
    const realtime = await Realtime.open("key", setup, on, fake.url);
    expect(fake.seen[0].session.tools).toEqual(setup.tools);
    const call = (call_id: string, more = {}) => ({ type: "function_call", call_id, name: "look", arguments: '{"at":2}', ...more });
    fake.say({ type: "response.done", response: { status: "completed", output: [call("c1"), call("c2", { executor: "server" })] } });
    await vi.waitFor(() => expect(fake.seen.at(-1)?.type).toBe("response.create"));
    expect(on.onToolCall.mock.calls).toEqual([["look", { at: 2 }]]);
    expect(fake.seen.at(-2).item).toEqual({ type: "function_call_output", call_id: "c1", output: '{"seen":1}' });
    realtime.close();
  });

  it("keeps news until the reply is over", async () => {
    const fake = await model(accept);
    const on = handlers();
    const realtime = await Realtime.open("key", setup, on, fake.url);
    fake.say({ type: "response.created", response: { id: "r1" } });
    fake.say(delta("r1", "i1"));
    await vi.waitFor(() => expect(on.onAudio).toHaveBeenCalled());
    realtime.tell("one");
    realtime.tell("two");
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.seen).toHaveLength(1);
    fake.say({ type: "response.done", response: { status: "completed" } });
    await vi.waitFor(() => expect(fake.seen.at(-1)?.type).toBe("response.create"));
    expect(fake.seen.at(-2).item.content[0].text).toBe("one\n\ntwo");
    realtime.close();
  });

  it("waits for all tools, and for the reply that is under way, before it asks for one about them", async () => {
    const fake = await model(accept);
    const on = handlers();
    const finish = new Map<string, () => void>();
    on.onToolCall.mockImplementation(((name: string) => new Promise((done) => finish.set(name, () => done({ name })))) as never);
    const realtime = await Realtime.open("key", setup, on, fake.url);
    const sent = () => fake.seen.slice(1).map((event) => event.item?.call_id ?? event.item?.content?.[0].text ?? event.type);
    const settled = () => new Promise((r) => setTimeout(r, 30));

    const call = (name: string) => ({ type: "function_call", call_id: name, name, arguments: "{}" });
    fake.say({ type: "response.done", response: { status: "completed", output: [call("quick"), call("slow")] } });
    await vi.waitFor(() => expect(finish.size).toBe(2));
    realtime.tell("news");
    finish.get("quick")!();
    await settled();
    expect(sent()).not.toContain("response.create"); // it would answer without the slow one

    // The person says something meanwhile, and is answered.
    fake.say({ type: "response.created", response: { id: "r2" } });
    await settled();
    finish.get("slow")!();
    await settled();
    expect(sent()).not.toContain("response.create"); // it would cut that answer off
    fake.say({ type: "response.done", response: { id: "r2", status: "completed" } });
    await vi.waitFor(() => expect(sent()).toContain("response.create"));
    await settled();
    expect(sent()).toEqual(["quick", "slow", "news", "response.create"]);
    realtime.close();
  });

  it("passes on news one reply at a time, also after a refusal", async () => {
    const fake = await model(accept);
    const realtime = await Realtime.open("key", setup, handlers(), fake.url);
    const asked = () => fake.seen.filter((event) => event.type === "response.create").length;
    realtime.tell("one");
    realtime.tell("two"); // the reply to the first has not begun yet
    await new Promise((r) => setTimeout(r, 30));
    expect(asked()).toBe(1);
    fake.say({ type: "error", error: { code: "user_speech_in_progress" } });
    await vi.waitFor(() => expect(asked()).toBe(2));
    realtime.close();
  });

  it("refuses a bad key with a reason", async () => {
    const fake = await model((_event, socket) => socket.close(3000));
    await expect(Realtime.open("key", setup, handlers(), fake.url)).rejects.toThrow("API key");
  });
});
