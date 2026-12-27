// A voice channel without Discord: what a person says goes in as Opus packets, and
// what the bot plays comes out as such. The player and the codec are the real ones.
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";

const FRAME_MS = 20;

export class FakeConnection extends EventEmitter {
  state: { status: string } = { status: "ready" };
  /** What everybody in the channel heard. */
  readonly played: Buffer[] = [];
  /** Who is listened to, and the stream of what they say. */
  readonly listening: Array<{ userId: string; stream: Readable }> = [];
  readonly receiver = {
    subscribe: (userId: string) => {
      const stream = new Readable({ objectMode: true, read() {} });
      this.listening.push({ userId, stream });
      return stream;
    },
  };
  private next: Buffer | undefined;

  // What the player calls.
  subscribe(player: any) { return player.subscribe(this); }
  setSpeaking() {}
  prepareAudioPacket(packet: Buffer) { this.next = packet; }
  dispatchAudio() {
    if (this.next) this.played.push(this.next);
    this.next = undefined;
    return true;
  }

  destroy() {
    this.state = { status: "destroyed" };
    this.emit("destroyed");
  }

  /** Say these packets, at the speed of speech. */
  async say(packets: Buffer[]) {
    const start = Date.now();
    for (const [i, packet] of packets.entries()) {
      const early = start + i * FRAME_MS - Date.now();
      if (early > 0) await new Promise((r) => setTimeout(r, early));
      this.listening.at(-1)!.stream.push(packet);
    }
  }
}

/** A tone, or silence: 16 bit PCM. */
export function tone(ms: number, { rate = 48_000, channels = 2, volume = 8_000 } = {}): Buffer {
  const pcm = Buffer.alloc((rate / 1000) * ms * channels * 2);
  for (let i = 0; i < pcm.length / 2; i++) {
    pcm.writeInt16LE(Math.round(volume * Math.sin((Math.floor(i / channels) * 2 * Math.PI * 440) / rate)), i * 2);
  }
  return pcm;
}

/** The PCM cut into packets of 20 ms, as Discord sends them. */
export function packetsOf(pcm: Buffer, encoder: { encode(frame: Buffer): Buffer }): Buffer[] {
  const size = 48 * FRAME_MS * 2 * 2;
  return Array.from({ length: Math.floor(pcm.length / size) }, (_, i) => encoder.encode(pcm.subarray(i * size, (i + 1) * size)));
}

/** The loudest sample. */
export function peak(pcm: Buffer): number {
  let loudest = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) loudest = Math.max(loudest, Math.abs(pcm.readInt16LE(i)));
  return loudest;
}
