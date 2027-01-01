// ---------------------------------------------------------------------------
// Wakes agents for what apps say is open
//
// The rules are in open-list.ts. This has the clock, asks Discord about a place, and
// hands the text to the session there. One timer serves all lists. The rows are the
// truth: they are read again whenever something was waited for, because an app can send
// a list, and a person stop one, at any moment.
// ---------------------------------------------------------------------------

import { getChannelConfig } from "../db/index.js";
import { createLogger } from "../logging/logger.js";
import { isRestarting } from "../restart.js";
import { isSdkSessionBusy } from "../sdk/index.js";
import { sendPayloadTo } from "../sdk/channel-target.js";
import { submitUnasked } from "../sdk/unasked-turn.js";
import type { Whereabouts } from "../shared/apps.js";
import { getAppConfig, profileAt } from "../shared/config.js";
import { ensureThread, isGuildTextChannel } from "../shared/discord-utils.js";
import { isQuiet } from "../shared/profiles.js";
import { threadEvents, type HowItEnded } from "../shared/thread-events.js";
import { begun, checkedList, hasThread, inThread, isFresh, isUsedUp, listKeyOf, noteWake, pluginKeyOf, threadNameOf, withFreshDay, withoutLastWake, withoutThread, type CheckResult } from "./check-list.js";
import {
  SLOW_MS, afterRestart, cutOffTooOften, decide, givenUp, held, inState, isOld, isOutage, isOutageOver, received, released, titleOf, turnEnded, woken, type OpenItem, type OpenList, type PluginPart, type SentList,
} from "./open-list.js";
import { appWith } from "./request.js";
import { findPlace, isRefusal, reasonOf, whyNotThere, type Target } from "./places.js";
import { tellOperator } from "./tell-operator.js";
import { allLists, areAppsStopped, deleteList, getList, saveList, setAppsStopped } from "./store.js";
import { firstLine, itemsOf, noticeText, wakeLine, wakeText, type Notice } from "./wake-text.js";

const log = createLogger("apps");

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** So long until a list is looked at again that cannot go out: no connection, not allowed any more, or an agent at work. */
const RETRY_MS = MINUTE;
const LONGEST_RETRY_MS = 30 * MINUTE;
/** Each wake can start an agent, and after a start of the bot many lists can be due. So at most this many in this time. */
const AT_ONCE = 3;
const AT_ONCE_MS = 5_000;
/** setTimeout() takes no more than about 24 days. */
const LONGEST_TIMER_MS = HOUR;

export type ListKey = Pick<OpenList, "app" | "name">;
/** "open": the bot makes the thread, and wakes the agent in the next step. */
type Step = "open" | "wake" | Notice;

/** Plugins whose check says what is open, by their key. */
export interface PluginChecks {
  /** It is on, works, and there is a place where it wakes. */
  isActive(key: string): boolean;
  /** The same, also while it has a problem. */
  isWanted(key: string): boolean;
  /** Why it can wake nobody now, in words for the log and the operator. */
  whyNot(key: string): string | undefined;
  /** Why no agent can be woken in this thread any more, although its channel is fine. */
  whyNotInThread(where: Whereabouts): string | undefined;
  /** Run the check before its time, if it may. Says when to look at the list again (ms). */
  lookAgain(key: string, now: number): number;
  /** Is there any that can wake somebody? */
  isAny(): boolean;
}

/** Who sends a list: an app from the config, or a plugin. */
interface Source {
  wakesPerHour: number;
  whyNot: (where: Whereabouts) => string | undefined;
}

const keyOf = ({ app, name }: ListKey): string => `${app}/${name}`;

export class WakeService {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The lists something is being done about. */
  private readonly atWork = new Set<string>();
  /** When to look at a list again that could not go out. */
  private readonly notBefore = new Map<string, number>();
  /** How often in a row. For a plugin each look can be another run of its check. */
  private readonly misses = new Map<string, number>();
  /** When an app woke an agent in a place, for its rate. */
  private readonly wakes = new Map<string, number[]>();
  /** When the last few things were begun, for all apps. */
  private begun: number[] = [];
  /** Before start() only a person can change something, for example with /stop. */
  private isStarted = false;
  private checks: PluginChecks | undefined;

  constructor(private readonly client: any) {}

  setChecks(checks: PluginChecks | undefined): void {
    this.checks = checks;
  }

  /** Discord is there, and no other bot works with these rows. */
  start(): void {
    this.isStarted = true;
    const now = Date.now();
    for (const list of allLists()) saveList(afterRestart(list, now));
    threadEvents.on("ended", this.onEnded);
    this.look();
  }

  stop(): void {
    this.isStarted = false;
    threadEvents.off("ended", this.onEnded);
    clearTimeout(this.timer);
  }

  // --- From the app ----------------------------------------------------------

  /** Keep the list as the app sent it. */
  receive(key: ListKey, sent: SentList, target?: Target): OpenList {
    const list = this.placed(received(getList(key), key, sent, Date.now()), target);
    saveList(list);
    this.notBefore.delete(keyOf(key));
    this.look();
    return list;
  }

  // --- From a plugin's check -------------------------------------------------

  /** `begin`: somebody chose to be woken from now on, for all that is open or only for what comes. */
  checked(plugin: { key: string } & Pick<PluginPart, "title" | "channelId">, result: CheckResult, begin?: "all" | "new"): OpenList {
    const key = listKeyOf(plugin.key);
    const found = checkedList(getList(key), plugin, result, Date.now());
    const list = begin ? begun(found, begin) : found;
    saveList(list);
    this.notBefore.delete(keyOf(key));
    this.look();
    return list;
  }

  /** The plugin is gone. An agent that is at work goes on. */
  forget(pluginKey: string): void {
    deleteList(listKeyOf(pluginKey));
  }

  /** Does anybody hear of it at all? Not of one whose plugin is off. */
  isWanted({ app }: OpenList): boolean {
    const key = pluginKeyOf(app);
    return key === undefined || (this.checks?.isWanted(key) ?? false);
  }

  /** Of a plugin: why nobody is woken for it, in words for people. */
  whyNot({ app }: OpenList): string | undefined {
    const key = pluginKeyOf(app);
    return key === undefined ? undefined : this.checks?.whyNot(key);
  }

  private sourceOf({ app }: ListKey): Source | undefined {
    const key = pluginKeyOf(app);
    if (key !== undefined) return this.checks?.isActive(key) ? { wakesPerHour: Infinity, whyNot: () => this.checks?.whyNot(key) } : undefined;
    const found = appWith(app, "wake");
    return found && { wakesPerHour: found.wakesPerHour, whyNot: (where) => whyNotThere(app, found, where) };
  }

  // --- From a person ---------------------------------------------------------

  /** Somebody stopped the agent in this place and the threads below it. How many items that holds. */
  hold(channelId: string): number {
    const here = allLists().filter((list) => list.placeId === channelId || this.parentOf(list) === channelId);
    for (const list of here) saveList(held(list));
    // Not those of a plugin that is off: nobody would be asked for them anyway, and /wakes does not show them.
    return here.filter((list) => this.isWanted(list)).reduce((sum, list) => sum + inState(list, "waiting", "woken", "given_up").length, 0);
  }

  /** The row does not say it while Discord has not answered. */
  private parentOf({ placeId, parentId }: OpenList): string | null | undefined {
    return parentId ?? this.client.channels.cache.get(placeId)?.parentId ?? getChannelConfig(placeId)?.parentId;
  }

  pause(key: ListKey): void {
    const list = getList(key);
    if (list) saveList({ ...list, paused: true });
  }

  goOn(key: ListKey): void {
    const list = getList(key);
    if (list) saveList(withFreshDay(released(list)));
    this.look();
  }

  /** False when there is nothing that could wake an agent. */
  stopAll(): boolean {
    if (Object.keys(getAppConfig().apps).length === 0 && allLists().length === 0 && !this.checks?.isAny()) return false;
    setAppsStopped(true);
    return true;
  }

  goOnAll(): void {
    setAppsStopped(false);
    this.look();
  }

  // --- The clock -------------------------------------------------------------

  /** After what is running now: a turn can end while its wake is still being handed over. */
  private readonly onEnded = ({ channelId, how }: { channelId: string; how: HowItEnded }): void => {
    queueMicrotask(() => {
      try {
        const now = Date.now();
        for (const list of allLists()) {
          if (list.placeId !== channelId) continue;
          const wasOurs = list.nextAt === null && inState(list, "woken").length > 0;
          saveList(turnEnded(how === "error" && wasOurs ? withoutLastWake(list) : list, how, now));
        }
        this.look();
      } catch (err) {
        log.error("Could not note the end of a turn", err, { channelId, how });
      }
    });
  };

  /** See what is due, soon. */
  private look(at = Date.now()): void {
    clearTimeout(this.timer);
    if (!this.isStarted) return;
    this.timer = setTimeout(this.tick, Math.min(Math.max(at - Date.now(), 0), LONGEST_TIMER_MS));
    this.timer.unref?.();
  }

  private readonly tick = (): void => {
    if (isRestarting()) return;
    let next = Infinity;
    try {
      const now = Date.now();
      this.begun = this.begun.filter((at) => at > now - AT_ONCE_MS);
      // Whoever waited longest comes first, or a busy list takes every wake that the rate leaves.
      for (const list of allLists().sort((a, b) => (a.lastWakeAt ?? 0) - (b.lastWakeAt ?? 0))) {
        if (this.atWork.has(keyOf(list))) continue;
        const step = this.nextStep(list, now);
        if (typeof step === "number") next = Math.min(next, step);
        else if (step && this.begun.length >= AT_ONCE) next = Math.min(next, this.begun[0] + AT_ONCE_MS);
        else if (step) {
          this.begun = [...this.begun, now];
          void this.take(list, step);
        }
      }
    } catch (err) {
      log.error("Could not look at the open lists", err);
      next = Date.now() + RETRY_MS;
    }
    if (next < Infinity) this.look(next);
  };

  /** What to do about it now, when to look again, or nothing. */
  private nextStep(list: OpenList, now: number): Step | number | undefined {
    const key = keyOf(list);
    const source = this.sourceOf(list);
    const isOpen = inState(list, "waiting", "woken").length > 0;
    if (!source) {
      // Work from weeks ago is not to begin when the app is back.
      if (isOpen && !list.asleep && isOld(list, now)) saveList({ ...list, asleep: true });
      return isOpen ? now + RETRY_MS : undefined;
    }
    // Known without Discord, so it takes nobody's turn.
    if (list.parentId !== undefined && source.whyNot({ ...list, id: list.placeId })) return isOpen ? now + RETRY_MS : undefined;
    const notBefore = this.notBefore.get(key) ?? 0;

    const state = { now, isWorking: isSdkSessionBusy(list.placeId), isStopped: areAppsStopped() };
    const decision = decide(list, { ...state, slowUntil: this.slowUntil(list, source, now) });
    // The end of the turn is what it waits for. This is in case nobody says so.
    if (decision === undefined) return isOpen && state.isWorking ? now + RETRY_MS : undefined;
    if (now < notBefore) return notBefore;
    // Nobody is woken, asked again or told on old news: it can be done long ago.
    if (list.plugin && typeof decision === "string" && !isFresh(list, now)) return this.checks!.lookAgain(pluginKeyOf(list.app)!, now);
    if (cutOffTooOften(list).length > 0) return "restarts";
    if (isOutage(list)) return "outage";
    if (decision === "give_up") return isOutageOver(list) ? "outage over" : "tries";
    if (typeof decision === "number" && !list.toldRate && decide(list, state) === "wake") return "rate";
    if (decision === "wake" && isUsedUp(list, now)) return "used up";
    if (decision === "wake" && list.plugin && !hasThread(list)) return "open";
    return decision;
  }

  /** When this app woke somebody there within the last hour. */
  private lately({ app, placeId }: OpenList, now: number): number[] {
    return (this.wakes.get(`${app}/${placeId}`) ?? []).filter((at) => at > now - HOUR);
  }

  /** Above its rate: when the app may wake somebody there again. */
  private slowUntil(list: OpenList, { wakesPerHour }: Source, now: number): number | undefined {
    const lately = this.lately(list, now);
    if (lately.length < wakesPerHour) return undefined;
    return Math.min(lately.at(-1)! + SLOW_MS, lately.at(-wakesPerHour)! + HOUR);
  }

  private async take(key: ListKey, step: Step): Promise<void> {
    const name = keyOf(key);
    this.atWork.add(name);
    try {
      const isDone = await this.does(key, step);
      if (isDone) this.reached(name);
      else this.missed(key);
    } catch (err) {
      log.error("Could not wake an agent", err, { app: key.app, list: key.name, step });
      this.missed(key);
    } finally {
      this.atWork.delete(name);
      this.look();
    }
  }

  private reached(name: string): void {
    this.notBefore.delete(name);
    this.misses.delete(name);
  }

  private missed(key: ListKey): void {
    const name = keyOf(key);
    const misses = pluginKeyOf(key.app) === undefined ? 0 : (this.misses.get(name) ?? 0);
    this.misses.set(name, misses + 1);
    this.notBefore.set(name, Date.now() + Math.min(RETRY_MS * 2 ** misses, LONGEST_RETRY_MS));
  }

  /** False: not now, look again later. */
  private async does(key: ListKey, step: Step): Promise<boolean> {
    const before = getList(key);
    if (!before) return true;
    if (step === "open") return this.open(before);
    if (before.plugin && !hasThread(before)) return this.tellPrivately(before, step);
    const found = await findPlace(this.client, before.placeId);
    // Discord took a moment. The list can be another one now, or held.
    const now = Date.now();
    const list = getList(key);
    if (isRestarting() || list?.placeId !== before.placeId || this.nextStep(list, now) !== step) return true;
    if ("problem" in found) {
      if (found.problem === "unreachable") return false;
      if (list.plugin && found.isHidden) return false;
      if (list.plugin) {
        saveList(withoutThread(list));
        log.warn(`The thread of ${titleOf(list)} is gone, so what its agent was told is on hold`, { channelId: list.placeId });
        return true;
      }
      saveList(givenUp(list, inState(list, "waiting", "woken")));
      log.error(`${key.app} cannot wake anybody any more: the place of its list "${key.name}" is gone`, undefined, { channelId: list.placeId });
      return true;
    }
    const { target } = found;
    if (list.plugin && this.checks?.whyNotInThread(target)) {
      saveList(withoutThread(list));
      log.warn(`${titleOf(list)} leaves its thread: ${this.checks.whyNotInThread(target)}`, { channelId: list.placeId });
      return true;
    }
    const source = this.sourceOf(key);
    if (!source || source.whyNot(target)) return false;
    if (step === "wake") this.wake(this.placed(list, target), target, source, now);
    else await this.tell(this.placed(list, target), target, step, now);
    return true;
  }

  /** Make the thread. Whatever a person or the check did meanwhile stays as it is. */
  private async open(before: OpenList): Promise<boolean> {
    const { channelId } = before.plugin!;
    const isStill = (list: OpenList | undefined): list is OpenList => list?.placeId === before.placeId && this.nextStep(list, Date.now()) === "open";
    let thread: Target & { delete?: () => Promise<unknown> };
    try {
      const channel = await this.client.channels.fetch(channelId, { force: true });
      if (!isStill(getList(before))) return true;
      if (!channel || !isGuildTextChannel(channel)) return this.cannotOpen(before, "that channel has no threads, or is gone");
      thread = await ensureThread(channel, threadNameOf(getList(before)!), "plugins");
    } catch (err) {
      if (!isRefusal(err)) throw err;
      return this.cannotOpen(before, reasonOf(err));
    }
    const list = getList(before);
    if (isStill(list)) saveList(inThread(list, thread));
    else await thread.delete?.().catch(() => {}); // nobody needs one with nothing in it
    return true;
  }

  private async cannotOpen(before: OpenList, why: string): Promise<boolean> {
    const list = getList(before);
    // Somebody chose another channel, or stopped it.
    if (list?.placeId !== before.placeId || this.nextStep(list, Date.now()) !== "open") return true;
    saveList(givenUp(list, inState(list, "waiting", "woken")));
    log.error(`${titleOf(list)} cannot open a thread`, undefined, { channelId: list.placeId, why });
    await tellOperator(this.client, `⚠️ **${titleOf(list)}** has something for an agent in <#${list.placeId}>, but I cannot open a thread there: ${why}. \`/plugins show\` can choose another place. I stopped trying: once that is repaired, \`/wakes\` has a menu to go on.`);
    return true;
  }

  /** There is no thread to say it in. */
  private async tellPrivately(before: OpenList, what: Notice | "wake"): Promise<boolean> {
    const list = getList(before);
    if (what === "wake" || !list || this.nextStep(list, Date.now()) !== what) return true;
    this.keepTold(list, what, itemsOf(what, list));
    await tellOperator(this.client, noticeText(what, list, Date.now()));
    return true;
  }

  private keepTold(list: OpenList, what: Notice, about: OpenItem[]): void {
    if (what === "outage") saveList({ ...list, toldOutage: true });
    else if (what === "rate") saveList({ ...list, toldRate: true });
    else if (what === "used up") saveList({ ...list, paused: true });
    else saveList(givenUp(list, about));
  }

  private wake(list: OpenList, target: Target, { wakesPerHour }: Source, now: number): void {
    const lately = this.lately(list, now);
    // Just below the rate it is above it again in a minute, and the operator knows.
    const isSlow = lately.length > wakesPerHour / 2;
    const { operatorUserId } = getAppConfig().discord;
    submitUnasked(target, {
      text: wakeText(list, now),
      userId: operatorUserId,
      userName: `${list.plugin ? "plugin" : "app"} ${titleOf(list)}`,
      channelName: `${list.plugin ? "plugin" : "app"}:${titleOf(list)}`,
      isFromApp: true,
    });
    // Only now: a list is not to say "woken" about something nobody was told.
    saveList(noteWake(woken(list, now, isSlow), now));
    this.wakes.set(`${list.app}/${list.placeId}`, [...lately, now]);
    log.info("Woke an agent", { app: titleOf(list), list: list.name, channelId: list.placeId, items: list.items.length });
    const profile = profileAt(target.id, target.parentId);
    if (profile && isQuiet(profile)) return; // strangers read along
    const line = list.plugin?.isNewThread
      ? sendPayloadTo(target, { content: `${operatorUserId ? `<@${operatorUserId}> ` : ""}${firstLine(list)}`, allowedMentions: { users: operatorUserId ? [operatorUserId] : [] } })
      : target.send(wakeLine(list));
    line.catch((err) => log.warn("Could not say who woke the agent", { channelId: list.placeId, error: String(err) }));
  }

  /** Tell the operator in the thread, and keep that they know. */
  private async tell(list: OpenList, target: Target, what: Notice, now: number): Promise<void> {
    const { operatorUserId } = getAppConfig().discord;
    const text = `${operatorUserId ? `<@${operatorUserId}> ` : ""}${noticeText(what, list, now)}`;
    const message = { content: text, allowedMentions: { users: operatorUserId ? [operatorUserId] : [] } };
    try {
      await sendPayloadTo(target, message);
    } catch (err) {
      if (!isRefusal(err)) throw err;
      log.error("The operator could not be told about an open list", err, { app: list.app, list: list.name, channelId: list.placeId, text });
    }
    // Not the one from before: something can have changed while Discord took the message.
    const latest = getList(list);
    if (latest?.placeId !== list.placeId) return;
    this.keepTold(latest, what, itemsOf(what, list));
  }

  private placed(list: OpenList, target: Target | undefined): OpenList {
    return target ? { ...list, parentId: target.parentId ?? null, guildId: target.guildId ?? null } : list;
  }
}
