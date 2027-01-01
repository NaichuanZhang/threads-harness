// A call: the bot in a voice channel, with the realtime model at the other end.
//
// It hears one person, the one it is there for. Discord sends every speaker as a
// stream of their own, and only theirs is subscribed to.
//
// The bot stays in the channel for as long as they do. The model's connection ends
// after some minutes of silence, and is opened again when there is something to say.

import type { VoiceBasedChannel } from "discord.js";
// @ts-ignore The build has to pass without the optional packages. With them, types are checked.
import type { AudioPlayer, AudioResource, VoiceConnection } from "@discordjs/voice";
import { FRAME_MS, Reply, SAMPLE_RATE, SILENT_OPUS, SilenceFiller } from "./audio.js";
import { Realtime, type RealtimeSetup, type VoiceTool } from "./realtime.js";

const JOIN_TIMEOUT_MS = 15_000;
const RECONNECT_MS = 5_000;
/** Of a reply that is talked over. Less was no more than its first word. */
const HEARD_MS = 1_500;
/** What is kept of somebody's words while the model connects. */
const MAX_BACKLOG = 30_000 / FRAME_MS;
/** What a new connection is told of the call so far. */
const REMEMBERED_LINES = 20;
const MAX_LINE_CHARS = 400;

/** Optional packages, because `@discordjs/voice` needs a newer Node than the bot does. */
export async function loadPackages() {
  try {
    // @ts-ignore see above
    const [voice, opus] = await Promise.all([import("@discordjs/voice"), import("opusscript")]);
    return { voice, Opus: opus.default };
  } catch (err) {
    console.warn("[voice] Voice packages did not load:", err);
    throw new Error("the voice packages are not installed on the bot's machine (they need Node 22.12 or newer)");
  }
}
type Packages = Awaited<ReturnType<typeof loadPackages>>;

const calls = new Map<string, Call>();
const joining = new Set<string>();

export const isJoining = (guildId: string): boolean => joining.has(guildId);
export const callIn = (guildId: string): Call | undefined => calls.get(guildId);

export interface CallOptions {
  channel: VoiceBasedChannel;
  userId: string;
  apiKey: string;
  /** What the model is told, asked for at each connection. Never throws. */
  prepare: () => Promise<RealtimeSetup>;
  /** Never throws. */
  onToolCall: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** The person speaks. Comes after the onHeard of what they talk over. */
  onSpeechStarted?: () => void;
  /** They have heard a reply, or a good part of it. `since`: when it began. */
  onHeard?: (since: number) => void;
  /** The call is over. With a reason when nobody asked for that. */
  onOver: (reason?: string) => void;
}

/** Join and start to listen. Throws with a reason that can be shown. */
export async function startCall(options: CallOptions): Promise<Call> {
  const guildId = options.channel.guild.id;
  if (calls.has(guildId) || joining.has(guildId)) throw new Error("I am already in a call on this server");
  joining.add(guildId);
  try {
    const call = new Call(options, await loadPackages());
    await call.start();
    calls.set(guildId, call);
    return call;
  } finally {
    joining.delete(guildId);
  }
}

export function endAllCalls(): void {
  for (const call of [...calls.values()]) call.end();
}

export class Call {
  readonly channelId: string;
  readonly userId: string;
  private readonly guildId: string;
  private readonly connection: VoiceConnection;
  private readonly player: AudioPlayer;
  /** Their memory is not garbage collected, and has room for some 14 calls at once: `end()` gives it back. */
  private readonly encoder: InstanceType<Packages["Opus"]>;
  private readonly decoder: InstanceType<Packages["Opus"]>;
  private readonly silence = new SilenceFiller();
  private readonly waiting: Reply[] = [];
  private playing: { reply: Reply; resource: AudioResource; since: number } | undefined;
  private realtime: Realtime | undefined;
  private connecting = false;
  private backlog: Buffer[] = [];
  private news: string[] = [];
  private readonly said: string[] = [];
  private timer: NodeJS.Timeout | undefined;
  private over = false;

  constructor(private readonly options: CallOptions, private readonly packages: Packages) {
    const { voice, Opus } = packages;
    const { channel } = options;
    this.channelId = channel.id;
    this.userId = options.userId;
    this.guildId = channel.guild.id;
    this.encoder = new Opus(SAMPLE_RATE, 1);
    this.decoder = new Opus(SAMPLE_RATE, 1);
    this.player = voice.createAudioPlayer();
    this.connection = voice.joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
    });
  }

  async start(): Promise<void> {
    const { voice } = this.packages;
    const { connection, player } = this;
    connection.on("error", (err: Error) => console.warn("[voice] Connection error:", err.message));
    player.on("error", (err: Error) => console.warn("[voice] Player error:", err.message));
    player.on(voice.AudioPlayerStatus.Idle, () => {
      // Not one that was talked over: stopSpeaking() has seen to that.
      if (this.playing) this.options.onHeard?.(this.playing.since);
      this.playing = undefined;
      this.playNext();
    });
    connection.on(voice.VoiceConnectionStatus.Destroyed, () => this.end("I was disconnected from the voice channel"));
    connection.on(voice.VoiceConnectionStatus.Disconnected, () => void this.reconnect());

    try {
      await Promise.all([
        this.connectModel(),
        voice.entersState(connection, voice.VoiceConnectionStatus.Ready, JOIN_TIMEOUT_MS).catch(() => {
          throw new Error("I could not connect to the voice channel");
        }),
      ]);
      if (this.over) throw new Error("the call ended before it began");
      connection.subscribe(player);
      this.listen();
      this.timer = setInterval(() => {
        const silence = this.silence.due(Date.now());
        if (silence) this.hear(silence);
      }, 50);
    } catch (err) {
      this.end();
      throw err;
    }
  }

  /** Hang up. The reason is shown. */
  end(reason?: string): void {
    if (this.over) return;
    this.over = true;
    clearInterval(this.timer);
    if (calls.get(this.guildId) === this) calls.delete(this.guildId);
    this.realtime?.close();
    this.player.stop(true);
    if (this.connection.state.status !== this.packages.voice.VoiceConnectionStatus.Destroyed) this.connection.destroy();
    this.encoder.delete();
    this.decoder.delete();
    this.options.onOver(reason);
  }

  // --- The model ----------------------------------------------------------------

  private async connectModel(): Promise<void> {
    this.connecting = true;
    try {
      const { apiKey, prepare, onToolCall } = this.options;
      const setup = await prepare();
      const soFar = this.said.length > 0 ? `\n\nThe call so far:\n${this.said.join("\n")}` : "";
      const realtime = await Realtime.open(apiKey, { ...setup, instructions: setup.instructions + soFar }, {
        onAudio: (itemId, pcm) => this.speak(itemId, pcm),
        onAudioDone: (itemId) => this.replies().find((reply) => reply.itemId === itemId)?.finish(),
        onSpeechStarted: () => {
          this.stopSpeaking();
          this.options.onSpeechStarted?.();
        },
        onSaid: (by, text) => this.remember(`${by === "user" ? "They" : "You"}: ${text}`),
        onToolCall,
        onEnd: (reason) => {
          this.realtime = undefined;
          for (const reply of this.replies()) reply.finish();
          if (reason) this.end(reason);
        },
      });
      if (this.over) return realtime.close(); // hung up, or joining failed meanwhile
      this.realtime = realtime;
      for (const pcm of this.backlog.splice(0)) realtime.hear(pcm);
      this.passOnNews(realtime);
    } finally {
      this.connecting = false;
    }
  }

  private wakeModel(): void {
    if (this.realtime || this.connecting || this.over) return;
    this.connectModel().catch((err: Error) => this.end(err.message));
  }

  private hear(pcm: Buffer): void {
    if (this.realtime) return this.realtime.hear(pcm);
    this.backlog.push(pcm);
    if (this.backlog.length > MAX_BACKLOG) this.backlog.shift();
    this.wakeModel();
  }

  /** Something happened that the person should hear about. */
  tell(text: string): void {
    this.news.push(text);
    if (this.realtime) this.passOnNews(this.realtime);
    else this.wakeModel();
  }

  /** The next connection asks for them by itself. */
  useTools(tools: VoiceTool[]): void {
    this.realtime?.useTools(tools);
  }

  private passOnNews(realtime: Realtime): void {
    for (const text of this.news.splice(0)) {
      realtime.tell(text);
      this.remember(text);
    }
  }

  private remember(line: string): void {
    this.said.push(line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line);
    if (this.said.length > REMEMBERED_LINES) this.said.shift();
  }

  // --- What the person says ---------------------------------------------------

  private listen(): void {
    if (this.over) return;
    const { voice } = this.packages;
    const stream = this.connection.receiver.subscribe(this.userId, { end: { behavior: voice.EndBehaviorType.Manual } });
    stream.on("data", (packet: Buffer) => {
      if (this.over) return; // the decoder is gone
      if (packet.equals(SILENT_OPUS)) return; // ends a burst of speech; SilenceFiller goes on from there
      let pcm: Buffer;
      try {
        pcm = this.decoder.decode(packet);
      } catch {
        return; // one broken packet is 20 ms
      }
      this.silence.heard(Date.now());
      this.hear(pcm);
    });
    stream.on("error", (err: Error) => {
      console.warn("[voice] Lost the incoming audio, listening again:", err.message);
      this.renewEncryption();
    });
    stream.once("close", () => setImmediate(() => this.listen()));
  }

  /**
   * @discordjs/voice 0.19.2 does not recover when the keys of its first group fail
   * (discordjs/discord.js#11653): 0, that group's number, counts as "none" there.
   * Later versions do this by themselves.
   */
  private renewEncryption(): void {
    const { state } = this.connection;
    const network = "networking" in state ? state.networking.state : undefined;
    const dave = network && "dave" in network ? network.dave : undefined;
    if (dave?.lastTransitionId === 0) dave.recoverFromInvalidTransition(0);
  }

  // --- What the model says ----------------------------------------------------

  private replies(): Reply[] {
    return this.playing ? [this.playing.reply, ...this.waiting] : this.waiting;
  }

  private speak(itemId: string, pcm: Buffer): void {
    let reply = this.replies().find((one) => one.itemId === itemId);
    if (!reply) {
      reply = new Reply(itemId, (frame) => this.encode(frame));
      this.waiting.push(reply);
    }
    reply.add(pcm);
    this.playNext();
  }

  private encode(frame: Buffer): Buffer {
    if (this.over) return SILENT_OPUS; // the encoder is gone
    return this.encoder.encode(frame, frame.length / 2);
  }

  private playNext(): void {
    if (this.playing || this.over) return;
    const reply = this.waiting.shift();
    if (!reply) return;
    const { voice } = this.packages;
    const resource = voice.createAudioResource(reply, { inputType: voice.StreamType.Opus });
    this.playing = { reply, resource, since: Date.now() };
    this.player.play(resource);
  }

  /** The person talks over the reply. */
  private stopSpeaking(): void {
    for (const reply of this.waiting.splice(0)) this.realtime?.truncate(reply.itemId, 0);
    if (!this.playing) return;
    const { reply, resource, since } = this.playing;
    const heard = reply.heardMs(resource.playbackDuration);
    this.realtime?.truncate(reply.itemId, heard);
    this.playing = undefined;
    if (heard >= HEARD_MS) this.options.onHeard?.(since);
    this.player.stop(true);
  }

  // --- The connection ---------------------------------------------------------

  /** Discord moves calls between servers. That looks like a disconnect, and mends itself. */
  private async reconnect(): Promise<void> {
    const { voice } = this.packages;
    const { Signalling, Connecting, Ready } = voice.VoiceConnectionStatus;
    try {
      await Promise.race([
        voice.entersState(this.connection, Signalling, RECONNECT_MS),
        voice.entersState(this.connection, Connecting, RECONNECT_MS),
      ]);
      await voice.entersState(this.connection, Ready, JOIN_TIMEOUT_MS);
    } catch {
      this.end("I was disconnected from the voice channel");
    }
  }
}
