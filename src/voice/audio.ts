// The sound of a call on its way in and out: PCM, 16 bit, mono, 24 kHz, the
// realtime model's own format. Opus converts to and from Discord's 48 kHz stereo
// by itself. No Discord and no network in here.

import { Readable } from "node:stream";

export const SAMPLE_RATE = 24_000;
export const FRAME_MS = 20;
const BYTES_PER_MS = (SAMPLE_RATE / 1000) * 2;
export const FRAME_BYTES = FRAME_MS * BYTES_PER_MS;

/** What Discord takes for "nothing to hear". */
export const SILENT_OPUS = Buffer.from([0xf8, 0xff, 0xfe]);

/** Longer than packets are late, shorter than a pause between words. */
const GAP_MS = 100;
/** Well over the 500 ms of silence after which the model takes its turn. */
const SILENCE_AFTER_SPEECH_MS = 2_000;

/**
 * Discord sends nothing while somebody is quiet, and the model only notices the end
 * of a sentence by the silence after it. This adds that silence, and then stops,
 * because every minute sent is paid for.
 */
export class SilenceFiller {
  private lastSound: number | null = null;
  private filled = 0;

  heard(now: number): void {
    this.lastSound = now;
    this.filled = 0;
  }

  /** The silence that is due now, or null. */
  due(now: number): Buffer | null {
    if (this.lastSound === null) return null;
    const quiet = now - this.lastSound;
    if (quiet < GAP_MS) return null;
    const ms = Math.min(quiet, SILENCE_AFTER_SPEECH_MS) - this.filled;
    if (ms < FRAME_MS) return null;
    const whole = Math.floor(ms / FRAME_MS) * FRAME_MS;
    this.filled += whole;
    return Buffer.alloc(whole * BYTES_PER_MS);
  }
}

/**
 * One reply as a stream of Opus packets, which the player takes at the speed of speech.
 * The model sends faster than that. If it falls behind, silence fills the hole.
 */
export class Reply extends Readable {
  private pcm = Buffer.alloc(0);
  private complete = false;
  private holes = 0;

  constructor(readonly itemId: string, private readonly encode: (frame: Buffer) => Buffer) {
    super({ objectMode: true, highWaterMark: 1 });
  }

  add(pcm: Buffer): void {
    this.pcm = Buffer.concat([this.pcm, pcm]);
  }

  /** Nothing more comes: end after what is there. */
  finish(): void {
    this.complete = true;
  }

  /** How much of the reply was heard, given how long the player has been playing it. */
  heardMs(playedMs: number): number {
    return Math.max(0, playedMs - this.holes * FRAME_MS);
  }

  override _read(): void {
    if (this.pcm.length >= FRAME_BYTES) {
      const frame = this.pcm.subarray(0, FRAME_BYTES);
      this.pcm = this.pcm.subarray(FRAME_BYTES);
      this.push(this.encode(frame));
    } else if (!this.complete) {
      this.holes++;
      this.push(SILENT_OPUS);
    } else if (this.pcm.length > 0) {
      const last = Buffer.concat([this.pcm, Buffer.alloc(FRAME_BYTES - this.pcm.length)]);
      this.pcm = Buffer.alloc(0);
      this.push(this.encode(last));
    } else {
      this.push(null);
    }
  }
}
