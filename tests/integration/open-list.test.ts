// The rules of a wake, without a clock, a session or Discord (src/interface/open-list.ts).
import { describe, expect, it } from "vitest";
import {
  afterRestart, GATHER_MS, cutOffTooOften, decide, givenUp, held, isOutage, received, released, toAskFor, turnEnded, woken, type OpenList, type SentList,
} from "../../src/interface/open-list.js";

const MIN = 60_000, HOUR = 60 * MIN;
const KEY = { app: "build-watch", name: "red" };
const sent = (ids: string[], over: Partial<SentList> = {}): SentList => ({
  placeId: "1", text: "Fix them.", againAfterMs: 10 * MIN, maxTries: 3, items: ids.map((id) => ({ id, text: `${id} failed` })), ...over,
});
const idle = { isWorking: false, isStopped: false };
const states = (list: OpenList) => Object.fromEntries(list.items.map(({ id, state }) => [id, state]));
/** A list with these items that was woken at 0, whose turn ended a minute later. */
const asked = (...ids: string[]) => turnEnded(woken(received(undefined, KEY, sent(ids), 0), 0), "done", MIN);

const gaveUp = (list: OpenList) => givenUp(list, list.items);

describe("what an app sends", () => {
  it("wakes for what is new, and once", () => {
    const list = received(undefined, KEY, sent(["a"]), 0);
    expect(decide(list, { ...idle, now: 0 })).toBe("wake");
    const out = woken(list, 0);
    expect(states(out)).toEqual({ a: "woken" });
    expect(decide(received(out, KEY, sent(["a"]), 5), { ...idle, isWorking: true, now: 5 })).toBeUndefined();
  });

  it("closes what is gone, and with an empty list everything", () => {
    const list = asked("a", "b");
    expect(states(received(list, KEY, sent(["b"]), 2 * MIN))).toEqual({ b: "woken" });
    const none = received(list, KEY, sent([]), 2 * MIN);
    expect(none).toMatchObject({ items: [], tries: 0, nextAt: null });
    expect(decide(none, { ...idle, now: 9 * HOUR })).toBeUndefined();
  });

  it("takes another text without waking anybody, and another place as a new list", () => {
    const list = asked("a");
    const same = received(list, KEY, sent(["a"], { text: "Fix it, please.", maxTries: 5 }), 2 * MIN);
    expect(same).toMatchObject({ text: "Fix it, please.", maxTries: 5, tries: 1 });
    expect(decide(same, { ...idle, now: 2 * MIN })).toBe(11 * MIN);
    const moved = received(list, KEY, sent(["a"], { placeId: "2" }), 2 * MIN);
    expect(moved).toMatchObject({ placeId: "2", tries: 0 });
    expect(decide(moved, { ...idle, now: 2 * MIN })).toBe("wake");
  });

  it("shares one wake for what comes within a minute, also while the agent works", () => {
    const more = received(woken(received(undefined, KEY, sent(["a"]), 0), 0), KEY, sent(["a", "b"]), 20_000);
    expect(decide(more, { ...idle, isWorking: true, now: 20_000 })).toBe(GATHER_MS);
    const all = received(more, KEY, sent(["a", "b", "c"]), 40_000);
    expect(decide(all, { ...idle, isWorking: true, now: GATHER_MS })).toBe("wake");
    expect(toAskFor(all).map(({ id }) => id)).toEqual(["a", "b", "c"]);
  });

  it("gathers for as long as the app says, not at all with 0, and a minute for a list from before it could say so", () => {
    const next = (gatherMs?: number) => received(woken(received(undefined, KEY, sent(["a"], { gatherMs }), 0), 0), KEY, sent(["a", "b"], { gatherMs }), 2_000);
    expect(decide(next(5_000), { ...idle, isWorking: true, now: 2_000 })).toBe(5_000);
    expect(decide(next(0), { ...idle, isWorking: true, now: 2_000 })).toBe("wake");
    expect(decide(next(undefined), { ...idle, isWorking: true, now: 2_000 })).toBe(GATHER_MS);
  });

  it("does not make a failing model be asked sooner", () => {
    const failed = turnEnded(woken(received(undefined, KEY, sent(["a"], { gatherMs: 0 }), 0), 0), "error", 1_000);
    expect(decide(received(failed, KEY, sent(["a", "b"], { gatherMs: 0 }), 2_000), { ...idle, now: 2_000 })).toBe(failed.nextAt);
  });
});

describe("what is still open", () => {
  it("is asked for again after the end of the turn, and never while the agent works", () => {
    const out = woken(received(undefined, KEY, sent(["a"]), 0), 0);
    expect(decide(out, { ...idle, isWorking: true, now: 5 * HOUR })).toBeUndefined();
    const over = turnEnded(out, "done", 40 * MIN);
    expect(decide(over, { ...idle, now: 41 * MIN })).toBe(50 * MIN);
    expect(decide(over, { ...idle, isWorking: true, now: 51 * MIN })).toBeUndefined();
    expect(decide(over, { ...idle, now: 50 * MIN })).toBe("wake");
  });

  it("starts the wait again with any turn there, and that uses no try", () => {
    const chatted = turnEnded(turnEnded(asked("a"), "done", 5 * MIN), "limit", 9 * MIN);
    expect(chatted.tries).toBe(1);
    expect(decide(chatted, { ...idle, now: 18 * MIN })).toBe(19 * MIN);
  });

  it("is given up a full wait after the last try, and a new item brings it back", () => {
    let list = asked("a");
    for (const at of [11, 22]) list = turnEnded(woken(list, at * MIN), "done", (at + 1) * MIN);
    expect(list.tries).toBe(3);
    expect(decide(list, { ...idle, now: 24 * MIN })).toBe(33 * MIN);
    expect(decide(list, { ...idle, now: 33 * MIN })).toBe("give_up");
    list = gaveUp(list);
    expect(states(list)).toEqual({ a: "given_up" });
    expect(decide(list, { ...idle, now: 9 * HOUR })).toBeUndefined();

    const more = received(list, KEY, sent(["a", "b"]), 9 * HOUR);
    expect(decide(more, { ...idle, now: 9 * HOUR })).toBe("wake");
    expect(woken(more, 9 * HOUR)).toMatchObject({ tries: 1, items: [{ id: "a", state: "woken" }, { id: "b", state: "woken" }] });
  });

  it("is asked for even when nobody said how the turn ended", () => {
    const out = woken(received(undefined, KEY, sent(["a"]), 0), 0);
    expect(decide(out, { ...idle, now: MIN })).toBe(10 * MIN);
    expect(decide(out, { ...idle, now: 10 * MIN })).toBe("wake");
  });
});

describe("a provider that does not answer", () => {
  it("uses no try, waits longer each time, and is told once", () => {
    let list = received(undefined, KEY, sent(["a"]), 0), at = 0;
    const pauses: number[] = [];
    for (let i = 0; i < 7; i++) {
      list = turnEnded(woken(list, at), "error", at);
      pauses.push((list.nextAt! - at) / MIN);
      expect(isOutage(list)).toBe(i >= 2);
      expect(list.tries).toBe(0);
      at = list.nextAt!;
      expect(decide(list, { ...idle, now: at })).toBe("wake");
    }
    expect(pauses).toEqual([1, 2, 4, 8, 16, 30, 30]);
    expect(isOutage({ ...list, toldOutage: true })).toBe(false);
    expect(turnEnded(woken({ ...list, toldOutage: true }, at), "done", at)).toMatchObject({ errors: 0, toldOutage: false });
  });

  it("lets what is new wait for the next attempt too", () => {
    let list = received(undefined, KEY, sent(["a"]), 0);
    for (const at of [0, 1, 3, 7]) list = turnEnded(woken(list, at * MIN), "error", at * MIN);
    list = received(list, KEY, sent(["a", "b"]), 9 * MIN);
    expect(decide(list, { ...idle, now: 9 * MIN })).toBe(15 * MIN);
  });

  it("is given up after a day of tries, and not after a day of nothing", () => {
    let list = received(undefined, KEY, sent(["a"]), 0), at = 0;
    while (decide(list, { ...idle, now: at }) === "wake") {
      list = turnEnded(woken(list, at), "error", at);
      at = list.nextAt!;
    }
    expect(decide(list, { ...idle, now: at })).toBe("give_up");
    expect(at / HOUR).toBeCloseTo(24, 0);
    // Something new does not change that, and somebody else's turn is not disturbed.
    expect(decide(received(list, KEY, sent(["a", "b"]), at), { ...idle, now: at })).toBe("give_up");
    expect(decide(list, { ...idle, isWorking: true, now: at })).toBeUndefined();

    const once = turnEnded(woken(received(undefined, KEY, sent(["a"]), 0), 0), "error", 0);
    expect(decide(once, { ...idle, now: 99 * HOUR })).toBe("wake");
  });

  it("lets an item that takes the place of another wait for the next attempt too", () => {
    let list = received(undefined, KEY, sent(["a"]), 0);
    for (const at of [0, 1, 3, 7]) list = turnEnded(woken(list, at * MIN), "error", at * MIN);
    expect(decide(received(list, KEY, sent(["b"]), 9 * MIN), { ...idle, now: 9 * MIN })).toBe(15 * MIN);
    // Somebody else's failed turn does not turn a short pause into a long one.
    const daily = { ...list, againAfterMs: 24 * HOUR };
    expect(turnEnded(daily, "error", 9 * MIN)).toEqual(daily);
  });

  it("does not count somebody else's failed turn", () => {
    expect(turnEnded(asked("a"), "error", 5 * MIN)).toMatchObject({ tries: 1, errors: 0, nextAt: 15 * MIN });
  });
});

describe("a person", () => {
  it("who stops the agent holds what is there, and nothing that comes later", () => {
    const list = received(asked("a"), KEY, sent(["a", "b"]), 2 * MIN);
    const stopped = held(list);
    expect(states(stopped)).toEqual({ a: "held", b: "held" });
    expect(turnEnded(stopped, "person", 2 * MIN)).toEqual(stopped);
    expect(decide(stopped, { ...idle, now: 9 * HOUR })).toBeUndefined();

    const more = received(stopped, KEY, sent(["a", "b", "c"]), 9 * HOUR);
    expect(decide(more, { ...idle, now: 9 * HOUR })).toBe("wake");
    expect(toAskFor(more).map(({ id }) => id)).toEqual(["c"]);
    expect(states(woken(more, 9 * HOUR))).toEqual({ a: "held", b: "held", c: "woken" });
    // What was given up is on the list too.
    expect(states(held(gaveUp(asked("a"))))).toEqual({ a: "held" });
  });

  it("brings it all back with Go on, with new tries", () => {
    expect(released({ ...held(asked("a")), paused: true })).toMatchObject({ paused: false, tries: 0, items: [{ state: "waiting" }] });
    expect(decide(released(gaveUp(asked("a"))), { ...idle, now: 9 * HOUR })).toBe("wake");
  });

  it("can pause a list, or stop all, also for what is new", () => {
    const list = received(undefined, KEY, sent(["a"]), 0);
    expect(decide({ ...list, paused: true }, { ...idle, now: HOUR })).toBeUndefined();
    expect(decide(list, { ...idle, isStopped: true, now: HOUR })).toBeUndefined();
    expect(received({ ...list, paused: true }, KEY, sent(["a"], { placeId: "2" }), HOUR).paused).toBe(true);
  });
});

it("above the rate it is slower, for new and old alike", () => {
  const list = received(undefined, KEY, sent(["a"]), 0);
  expect(decide(list, { ...idle, now: MIN, slowUntil: 8 * MIN })).toBe(8 * MIN);
  expect(decide(list, { ...idle, now: 8 * MIN, slowUntil: 8 * MIN })).toBe("wake");
  const told = { ...list, toldRate: true };
  expect(turnEnded(woken(told, 8 * MIN, true), "done", 9 * MIN).toldRate).toBe(true);
  expect(woken(told, 8 * MIN).toldRate).toBe(false);
});

it("a clock that was ahead holds nothing up", () => {
  const list = received(turnEnded(woken(received(undefined, KEY, sent(["a"]), 0), 24 * HOUR), "done", 24 * HOUR), KEY, sent(["a", "b"]), 0);
  expect(decide(list, { ...idle, now: 0 })).toBe("wake");
});

describe("a restart", () => {
  it("asks again at once for what was cut off, says so, and gives the try back", () => {
    const list = afterRestart(woken(received(undefined, KEY, sent(["a"]), 0), 0), MIN);
    expect(list).toMatchObject({ wasCutOff: true, tries: 0, items: [{ state: "woken", restarts: 1 }] });
    expect(decide(list, { ...idle, now: MIN })).toBe("wake");
    expect(woken(list, MIN)).toMatchObject({ wasCutOff: false, tries: 1 });
  });

  it("gives up on what was cut off three times, once the operator knows", () => {
    let list = received(undefined, KEY, sent(["a"]), 0);
    for (let i = 0; i < 3; i++) {
      expect(cutOffTooOften(list)).toEqual([]);
      list = afterRestart(woken(list, i), i);
    }
    expect(cutOffTooOften(list).map(({ id }) => id)).toEqual(["a"]);
    expect(cutOffTooOften(afterRestart(list, 9))).toHaveLength(1); // the bot went down before it could say so
    expect(states(givenUp(received(list, KEY, sent(["a", "b"]), 4), cutOffTooOften(list)))).toEqual({ a: "given_up", b: "waiting" });
  });

  it("changes nothing for an agent that was idle, and for what is held", () => {
    const list = asked("a");
    expect(afterRestart(list, 5 * MIN)).toEqual(list);
    expect(afterRestart(held(list), 5 * MIN)).toEqual(held(list));
  });

  it("lets a list that is a day old wait for its app", () => {
    const list = afterRestart(asked("a"), 25 * HOUR);
    expect(decide(list, { ...idle, now: 25 * HOUR })).toBeUndefined();
    expect(decide(received(list, KEY, sent(["a"]), 26 * HOUR), { ...idle, now: 26 * HOUR })).toBe("wake");
  });
});
