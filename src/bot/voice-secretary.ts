// What the bot can do in a voice call: look after the threads of the server. The
// agents in them do the work; the voice model hands it out and reports back.
//
// It acts for one person and sees what they see. Its words are heard by everybody in
// the channel, so private threads stay out, and so does what guests wrote: that could
// otherwise tell it what to do. Threads on a model server stay out as well, because
// everything it sees goes to the voice model's cloud, unless the operator has said that
// threads are shared across models.

import path from "node:path";
import { ChannelType, SnowflakeUtil, type AnyThreadChannel, type GuildMember, type TextChannel, type ThreadChannel, type VoiceBasedChannel } from "discord.js";
import { findLiveQuestionForMessage, isWaitingForAnswer, resolveQuestion } from "../agent/questions.js";
import { handleDiscordTool } from "../agent/tools.js";
import { getChannelConfig } from "../db/index.js";
import { findThreads, providersIn } from "../db/threads.js";
import { handleMemoryTool } from "../memory/tools.js";
import { providerOf } from "../providers/registry.js";
import { areThreadsShared, handleThreadTool, isOnSameServer } from "../sdk/find-threads.js";
import { activeSdkSessions, interruptSdkSession, isSdkSessionBusy, plannedAgent, refusedProvider, type SdkChannelTarget } from "../sdk/index.js";
import { readProject } from "../sdk/project.js";
import { guestThreadFor, mayUse, refusalNote } from "../shared/access.js";
import { getAppConfig } from "../shared/config.js";
import { serverProblem } from "../shared/local-model.js";
import { askAboutUnlisted } from "../shared/server-list-refresh.js";
import { describeThreadModelChoice } from "../shared/thread-model.js";
import { profileNote } from "./model-switch.js";
import { threadEvents } from "../shared/thread-events.js";
import type { RealtimeSetup, VoiceTool } from "../voice/realtime.js";
import { dispatchToSdkSession } from "./messages.js";
import { choiceNamed } from "./model-choices.js";
import { resolveStartModel, startLabel } from "./model-show.js";
import { openThread } from "./open-thread.js";
import { whyNoThreads } from "./thread-target.js";
import { holdItems } from "./wakes.js";
import { ago, instructionsFor, type KnownThread } from "./voice-context.js";
import { VoiceMessages } from "./voice-message.js";
import { CallPlugins } from "./voice-plugins.js";
import { modelNames, toolsFor } from "./voice-tools.js";

const MAX_CHANNELS = 40;
const LISTED_THREADS = 10;
const READ_MESSAGES = 8;
/** Threads the bot has worked in, to tell them from those of others. */
const MAX_KNOWN_THREADS = 1_000;
const LISTED_PER_CHANNEL = 3;
const RECENT_MS = 24 * 60 * 60 * 1000;
const FOUND_MEMORIES = 5;
const MAX_MESSAGE_CHARS = 1_200;
const MAX_NEWS_CHARS = 1_500;

/** Without this in the answers of the tools, the model looks into the thread again and again, and talks each time. */
export const AT_WORK = "The agent is at work. You will get news when it is done. Say so and wait: do not look into the thread before that.";

const shorten = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

export interface SecretaryOptions {
  channel: VoiceBasedChannel;
  member: GuildMember;
  /** Where a task goes when no channel is named. */
  usualChannelId?: string | null;
}

export class Secretary {
  private readonly channels: TextChannel[];
  private readonly usual: TextChannel | undefined;
  /** Thread ids by the short number the model knows them under: it would get the digits of an id wrong. */
  private readonly numbers: string[] = [];
  /** Threads it gave work to. It reports on these. */
  private readonly watched = new Set<string>();
  private readonly messages: VoiceMessages;
  /** For the operator only: they bring programs into the call, whose answers go to the voice model. */
  private readonly plugins: CallPlugins | undefined;
  private tell: (text: string) => void = () => {};
  private useTools: (tools: VoiceTool[]) => void = () => {};

  constructor(private readonly options: SecretaryOptions) {
    const { channel, member, usualChannelId } = options;
    const me = channel.guild.members.me;
    this.messages = new VoiceMessages(channel, member);
    this.plugins = member.id === getAppConfig().discord.operatorUserId ? new CallPlugins(channel, member.id) : undefined;
    this.channels = [...channel.guild.channels.cache.values()]
      .filter((one): one is TextChannel =>
        one.type === ChannelType.GuildText && !whyNoThreads(one, { person: member, me }, { bot: ["SendMessages", "CreatePublicThreads"] }))
      .sort((a, b) => a.rawPosition - b.rawPosition);
    const recent = findThreads({ scope: { guildId: channel.guild.id }, self: channel.id }, LISTED_THREADS).map((t) => t.parentId);
    const open = this.channels.filter((one) => mayBeHeard(one.id));
    this.usual = [usualChannelId, ...recent].map((id) => open.find((one) => one.id === id)).find(Boolean) ?? open[0];
  }

  /** What the voice model has to know. Again for each connection, as things change. */
  async prepare(): Promise<RealtimeSetup> {
    const { channel, member } = this.options;
    const channels = this.channels.slice(0, MAX_CHANNELS);
    const open = await this.openThreads().catch((err: Error) => {
      console.warn("[voice] Could not list the open threads:", err.message);
      return [];
    });
    const recent = open.filter((one) => Date.now() - lastUsed(one) < RECENT_MS).slice(0, LISTED_THREADS);
    return {
      instructions: instructionsFor({
        name: member.displayName,
        server: channel.guild.name,
        channels: channels.map((one) => ({ name: one.name, project: projectOf(one) })),
        threads: recent.map((one) => this.describe(one)),
      }),
      tools: this.tools(),
    };
  }

  private tools(): VoiceTool[] {
    const writable = this.messages.names().slice(0, MAX_CHANNELS).map(({ name }) => name);
    return toolsFor(this.channels.slice(0, MAX_CHANNELS), this.usual, { writable, plugins: this.plugins?.tools() });
  }

  personSpeaks(): void {
    this.messages.personSpeaks();
  }

  botWasHeard(since: number): void {
    this.messages.botWasHeard(since);
  }

  /** Report from now on, and say when there are other tools. Returns how to stop. */
  watch(tell: (text: string) => void, useTools: (tools: VoiceTool[]) => void = () => {}): () => void {
    this.tell = tell;
    this.useTools = useTools;
    threadEvents.on("answered", this.onAnswered);
    threadEvents.on("asking", this.onAsking);
    return () => {
      threadEvents.off("answered", this.onAnswered);
      threadEvents.off("asking", this.onAsking);
    };
  }

  async run(name: string, args: Record<string, unknown>): Promise<unknown> {
    console.log(`[voice] Tool ${name}`);
    try {
      switch (name) {
        case "list_threads": return await this.list(text(args.search));
        case "server_overview": return await this.overview();
        case "read_thread": return await this.read(await this.thread(args.thread));
        case "start_thread": return await this.start(needed(args.task, "task"), text(args.channel), text(args.model));
        case "send_to_thread": return await this.send(await this.thread(args.thread), needed(args.message, "message"));
        case "stop_thread": return await this.stop(await this.thread(args.thread));
        case "search_memory": return await this.remembered(needed(args.query, "query"));
        case "write_message": return await this.messages.prepare(needed(args.channel, "channel"), needed(args.to, "to"), needed(args.message, "message"));
        case "send_message": return await this.messages.send();
        case "change_tools": return this.changeTools(text(args.action), text(args.plugin));
        default: return this.plugins?.has(name) ? await this.plugins.run(name, args) : { error: `There is no tool ${name}` };
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  // --- Tools --------------------------------------------------------------------

  private get place() {
    const { channel } = this.options;
    return { channelId: channel.id, guildId: channel.guild.id };
  }

  private changeTools(action: string, plugin: string): object {
    const { plugins } = this;
    if (!plugins) return { error: "Only the operator of the bot can do that" };
    if (action !== "add" && action !== "remove") return plugins.list();
    plugins.change(needed(plugin, "plugin"), action === "add");
    this.useTools(this.tools());
    return { done: true, ...plugins.list() };
  }

  private async list(search: string): Promise<object> {
    const input = { scope: "server", limit: LISTED_THREADS, ...(search ? { query: search } : {}) };
    const answer = JSON.parse(await handleThreadTool(search ? "search_threads" : "list_threads", input, { ...this.place, isBusy: isSdkSessionBusy }));
    if (answer.error) return answer;
    const threads = await Promise.all(
      answer.threads.map(async ({ id, title, status, last_message, excerpts }: any) => {
        const thread = await this.visible(id);
        if (!thread) return undefined;
        // What strangers wrote is left out here as well.
        const found = excerpts?.filter((one: { by: string }) => one.by !== "outsider").map((one: { by: string; text: string }) => `${one.by}: ${shorten(one.text, 200)}`);
        return {
          thread: this.numberOf(id), title, channel: thread.parent?.name, status, model: modelIn(thread),
          ...(last_message ? { last_message: ago(Date.parse(last_message)) } : {}),
          found,
        };
      }),
    );
    return { threads: threads.filter(Boolean), more: answer.more === true };
  }

  private async overview(): Promise<object> {
    const open = await this.openThreads();
    return {
      server: this.options.channel.guild.name,
      open_threads: open.length,
      channels: this.channels.slice(0, MAX_CHANNELS).map((channel) => {
        const own = open.filter((one) => one.parentId === channel.id);
        const latest = own.slice(0, LISTED_PER_CHANNEL).map((one) => this.describe(one));
        return {
          name: channel.name,
          project: projectOf(channel),
          open_threads: own.length,
          last_used: latest.map(({ channel: _here, ...thread }) => thread),
        };
      }),
    };
  }

  private async remembered(query: string): Promise<object> {
    const answer = JSON.parse(await handleMemoryTool("memory_search", { query, max_results: FOUND_MEMORIES }));
    const files = (answer.local ?? []).map((one: { path: string; chunkText: string }) => ({ from: one.path, text: shorten(one.chunkText, MAX_MESSAGE_CHARS) }));
    const cloud = (answer.mem9 ?? []).map((one: { content: string }) => ({ text: shorten(one.content, MAX_MESSAGE_CHARS) }));
    return { found: [...files, ...cloud] };
  }

  private async read(thread: ThreadChannel): Promise<object> {
    const answer = JSON.parse(await handleDiscordTool("get_channel_history", { channel_id: thread.id, limit: READ_MESSAGES }, this.place));
    if (answer.error) return answer;
    const messages = answer.messages.filter((one: { untrusted?: true }) => !one.untrusted);
    const busy = isSdkSessionBusy(thread.id);
    return {
      title: thread.name,
      status: busy ? "busy" : "idle",
      model: modelIn(thread),
      ...(busy && this.watched.has(thread.id) ? { next: AT_WORK } : {}),
      messages: messages.map((one: { author: string; content: string }) => ({ by: one.author, text: shorten(one.content, MAX_MESSAGE_CHARS) })),
    };
  }

  private async start(task: string, channelName: string, model: string): Promise<object> {
    const named = channelName.replace(/^#/, "").toLowerCase();
    const channel = named ? this.channels.find((one) => one.name.toLowerCase() === named) : this.usual;
    if (!channel) return { error: named ? `There is no channel ${named} to start a thread in` : "There is no channel to start a thread in" };
    if (!mayBeHeard(channel.id)) {
      return { error: `Threads in ${channel.name} run on a model server of their own, and a voice call would take them to the cloud. They can only be used in writing` };
    }
    const { member } = this.options;
    const choice = model ? choiceNamed(model) : undefined;
    if (model && choice?.kind !== "model") return { error: `There is no model ${model}. There are: ${modelNames().join(", ")}` };
    const profile = choice && profileNote({ channelId: channel.id });
    if (profile) return { error: profile };
    const chosen = choice?.kind === "model" ? providerOf(choice.id) : undefined;
    const refused = chosen ? (mayUse(member.id, chosen) ? undefined : chosen) : refusedProvider(member.id, channel.id);
    if (refused) return { error: refusalNote(refused) };
    const problem = choice ? undefined : await serverProblemIn(channel.id);
    if (problem) return { error: problem };
    const note = choice ? `🎙️ voice, ${describeThreadModelChoice(choice)}` : "🎙️ voice";
    const thread = await openThread({ channel, prompt: task, userId: member.id, userName: member.displayName, note, choice });
    this.watched.add(thread.id);
    this.post(`🎙️ Started <#${thread.id}>`);
    return { started: true, thread: this.numberOf(thread.id), channel: channel.name, model: modelIn(thread), next: AT_WORK };
  }

  private async send(thread: ThreadChannel, message: string): Promise<object> {
    const { member } = this.options;
    const refused = refusedProvider(member.id, thread.id, thread.parentId);
    if (refused) return { error: refusalNote(refused) };
    const problem = await serverProblemIn(thread.id, thread.parentId);
    if (problem) return { error: problem };
    this.watched.add(thread.id);
    const echo = await thread.send({ content: `**${member.displayName}** (🎙️ voice): ${shorten(message, 1_800)}`, allowedMentions: { parse: [] } });
    const question = findLiveQuestionForMessage(thread.id, member.id);
    if (question && resolveQuestion(question.id, message, "voice") !== null) return { answered_its_question: true, next: AT_WORK };
    await dispatchToSdkSession({
      target: thread as unknown as SdkChannelTarget,
      replyTarget: thread,
      text: message,
      userId: member.id,
      userName: member.displayName,
      sessionThreadId: thread.id,
      channelId: thread.id,
      guildId: thread.guildId,
      isDM: false,
      channelName: thread.name,
      discordMessageId: echo.id,
      attachmentNames: [],
    });
    return { sent: true, next: AT_WORK };
  }

  private async stop(thread: ThreadChannel): Promise<object> {
    const note = holdItems(thread.id) ? { note: "What apps wanted from it is on hold, until somebody chooses Go on in /wakes" } : {};
    if (!isSdkSessionBusy(thread.id)) return { error: "Nothing is running there", ...note };
    // They know. It reports again with the next work it gets.
    const reports = this.watched.delete(thread.id);
    const result = await interruptSdkSession(thread.id);
    if (result?.ok) return { stopped: true, ...note };
    if (reports) this.watched.add(thread.id);
    return { error: "It could not be stopped", ...note };
  }

  // --- Reports ------------------------------------------------------------------

  private readonly onAnswered = ({ channelId, reply, error, stopped }: { channelId: string; reply: string; error?: string; stopped?: true }) => {
    // With work left it goes on by itself, and another answer comes.
    if (!this.watched.has(channelId) || isSdkSessionBusy(channelId)) return;
    const what = stopped ? "was stopped before it was done."
      : error ? `stopped with an error: ${error}`
      : `answered: ${reply || "(no text)"}`;
    void this.report(channelId, what);
  };

  private readonly onAsking = ({ channelId, question, options }: { channelId: string; question: string; options: string[] }) => {
    if (!this.watched.has(channelId)) return;
    void this.report(channelId, `asks: ${question}${options.length > 0 ? ` Choices: ${options.join(" / ")}` : ""}`);
  };

  private async report(threadId: string, what: string): Promise<void> {
    const thread = await this.visible(threadId);
    if (thread) this.tell(`[News from thread ${this.numberOf(threadId)}, "${thread.name}". Nobody said this aloud.] It ${shorten(what, MAX_NEWS_CHARS)}`);
  }

  // --- Threads --------------------------------------------------------------------

  private numberOf(threadId: string): number {
    const known = this.numbers.indexOf(threadId);
    return known >= 0 ? known + 1 : this.numbers.push(threadId);
  }

  private async thread(number: unknown): Promise<ThreadChannel> {
    const id = this.numbers[Number(number) - 1];
    const thread = id ? await this.visible(id) : undefined;
    if (!thread) throw new Error("There is no thread with that number. list_threads shows them");
    return thread;
  }

  /** The thread, if the person can see it, and it may be spoken about in the channel and to the voice model. */
  private async visible(threadId: string): Promise<ThreadChannel | undefined> {
    const { channel } = this.options;
    const thread = await channel.client.channels.fetch(threadId).catch(() => null);
    if (!thread?.isThread() || thread.guildId !== channel.guild.id) return undefined;
    return this.maySpeakOf(thread, providersIn([thread.id]).get(thread.id)) ? thread : undefined;
  }

  private maySpeakOf(thread: AnyThreadChannel, answeredBy: string[] = []): boolean {
    return thread.type !== ChannelType.PrivateThread
      && !guestThreadFor(thread.id)
      && Boolean(thread.permissionsFor(this.options.member)?.has("ViewChannel"))
      && (areThreadsShared() || isOnSameServer(thread, answeredBy, undefined));
  }

  /**
   * Those of the bot that are open in Discord, the last used first. Discord closes a
   * thread after a day or more without a message. Titles others gave their own threads stay out.
   */
  private async openThreads(): Promise<AnyThreadChannel[]> {
    const { channel } = this.options;
    const { threads } = await channel.guild.channels.fetchActiveThreads();
    const known = new Set(findThreads({ scope: { guildId: channel.guild.id }, self: channel.id }, MAX_KNOWN_THREADS).map(({ id }) => id));
    const own = [...threads.values()].filter((one) => known.has(one.id) && this.channels.some(({ id }) => id === one.parentId));
    const providers = providersIn(own.map(({ id }) => id));
    return own.filter((one) => this.maySpeakOf(one, providers.get(one.id))).sort((a, b) => lastUsed(b) - lastUsed(a));
  }

  private describe(thread: AnyThreadChannel): KnownThread {
    return {
      thread: this.numberOf(thread.id),
      title: thread.name,
      channel: this.channels.find(({ id }) => id === thread.parentId)?.name ?? "",
      status: isWaitingForAnswer(thread.id) ? "waiting for an answer" : isSdkSessionBusy(thread.id) ? "busy" : "idle",
      last_message: ago(lastUsed(thread)),
    };
  }

  /** In the chat of the voice channel. */
  private post(content: string): void {
    void this.options.channel.send({ content, allowedMentions: { parse: [] } }).catch(() => {});
  }
}

const lastUsed = (thread: AnyThreadChannel): number => SnowflakeUtil.timestampFrom(thread.lastMessageId ?? thread.id);

/** The name of the folder. The rest of its path is nobody's business. */
function projectOf(channel: TextChannel): string | undefined {
  const project = readProject(getChannelConfig(channel.id)?.settings);
  return project && path.basename(project.dir);
}

/** May a voice call take what is said in this channel to the voice model? */
const mayBeHeard = (channelId: string): boolean => areThreadsShared() || !plannedAgent(channelId).server;

/** What the agent of a thread runs on, or would run on next. */
function modelIn(thread: { id: string; parentId: string | null }): string {
  const running = activeSdkSessions().find(({ channelId }) => channelId === thread.id);
  return startLabel(running?.model ? { model: running.model, server: running.server, source: "" } : resolveStartModel(thread.id, thread.parentId));
}

/** Why no agent can start there, when it is on a model server that cannot be used. The call would wait for news in vain. */
async function serverProblemIn(channelId: string, parentId?: string | null): Promise<string | undefined> {
  const { server } = plannedAgent(channelId, parentId);
  // An agent that is up keeps the key it has.
  if (!server || activeSdkSessions().some((one) => one.channelId === channelId)) return undefined;
  await askAboutUnlisted(server);
  return serverProblem(server);
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function needed(value: unknown, name: string): string {
  if (!text(value)) throw new Error(`${name} is missing`);
  return text(value);
}
