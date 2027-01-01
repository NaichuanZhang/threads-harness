// Live view canvas input: pointer capture, touch drag, two-finger scroll,
// double-click counting, preventScroll focus, and release cleanup.
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { parseHumanInput, type HumanInput } from "../../src/browser/page-scripts.js";
import { renderViewerPage } from "../../src/browser/view-page.js";

interface MockListener {
  (event: Record<string, unknown>): void;
}

function mountViewer() {
  const html = renderViewerPage("b-test");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const script = scripts[scripts.length - 1];
  if (!script) throw new Error("viewer script not found");

  const listeners = new Map<string, Map<string, MockListener[]>>();
  const captures = new Set<number>();
  const focusCalls: Array<unknown> = [];
  let rect = { left: 100, top: 80, width: 640, height: 400 };
  let shiftTopOnFocus = 0;

  function makeEl(id: string) {
    const classes = new Set<string>();
    const elListeners = new Map<string, MockListener[]>();
    listeners.set(id, elListeners);
    return {
      id,
      textContent: "",
      value: "",
      disabled: false,
      hidden: id === "hb",
      children: [] as unknown[],
      firstChild: null,
      className: "",
      classList: {
        toggle(name: string, force?: boolean) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        contains(name: string) {
          return classes.has(name);
        },
      },
      getContext: () => ({ drawImage() {} }),
      getBoundingClientRect: () => ({ ...rect }),
      focus(opts?: unknown) {
        focusCalls.push(opts);
        if (shiftTopOnFocus) {
          rect = { ...rect, top: rect.top + shiftTopOnFocus };
          shiftTopOnFocus = 0;
        }
      },
      setPointerCapture(pointerId: number) {
        captures.add(pointerId);
      },
      hasPointerCapture(pointerId: number) {
        return captures.has(pointerId);
      },
      releasePointerCapture(pointerId: number) {
        captures.delete(pointerId);
      },
      setAttribute() {},
      appendChild() {},
      removeChild() {},
      addEventListener(type: string, fn: MockListener) {
        const list = elListeners.get(type) ?? [];
        list.push(fn);
        elListeners.set(type, list);
      },
    };
  }

  const ids = ["cv", "dot", "state", "url", "note", "take", "close", "hb", "chips", "hbnote", "hbsend", "hberr"];
  const elements = new Map(ids.map((id) => [id, makeEl(id)]));

  const sent: Array<Record<string, unknown>> = [];
  let activeWs: { readyState: number; onopen?: () => void; onmessage?: (ev: { data: string }) => void } | null = null;
  class FakeWebSocket {
    readyState = 1;
    binaryType = "arraybuffer";
    onopen?: () => void;
    onmessage?: (ev: { data: string }) => void;
    onclose?: () => void;
    constructor() {
      activeWs = this;
    }
    send(raw: string) {
      sent.push(JSON.parse(raw));
    }
  }

  const timers = new Map<number, () => void>();
  let lastTimer = 0;
  let now = 10_000;
  const FakeDate = { now: () => now };

  const context = vm.createContext({
    Date: FakeDate,
    URLSearchParams,
    WebSocket: FakeWebSocket,
    Blob,
    location: { protocol: "http:", host: "127.0.0.1:3000", pathname: "/browser/b-test", search: "?t=tok" },
    document: {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: () => makeEl("dyn"),
    },
    window: {},
    setInterval: () => 0,
    setTimeout: (run: () => void) => {
      timers.set(++lastTimer, run);
      return lastTimer;
    },
    clearTimeout: (id: number) => void timers.delete(id),
  });

  vm.runInContext(script, context);
  activeWs?.onopen?.();
  activeWs?.onmessage?.({ data: JSON.stringify({ t: "state", state: "human-control", url: "https://example.com/", title: "Test" }) });

  function dispatch(type: string, event: Record<string, unknown> = {}) {
    let prevented = false;
    const ev = {
      type,
      clientX: rect.left,
      clientY: rect.top,
      button: 0,
      buttons: 0,
      detail: 0,
      pointerId: 1,
      pointerType: "mouse",
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      deltaX: 0,
      deltaY: 0,
      preventDefault() {
        prevented = true;
      },
      ...event,
    };
    for (const fn of listeners.get("cv")?.get(type) ?? []) fn(ev);
    return { prevented };
  }

  function parsedInputs(): HumanInput[] {
    return sent
      .filter((m) => m.t === "mouse" || m.t === "key" || m.t === "text")
      .map((m) => {
        const parsed = parseHumanInput(m);
        expect(parsed, `invalid wire message: ${JSON.stringify(m)}`).not.toBeNull();
        return parsed!;
      });
  }

  return {
    html,
    sent,
    captures,
    focusCalls,
    cv: elements.get("cv")!,
    advanceTime: (ms: number) => {
      now += ms;
    },
    /** Long enough for whatever waits. */
    wait: () => {
      const due = [...timers.values()];
      timers.clear();
      for (const run of due) run();
    },
    setShiftTopOnFocus: (dy: number) => {
      shiftTopOnFocus = dy;
    },
    setState: (state: string) => {
      activeWs?.onmessage?.({ data: JSON.stringify({ t: "state", state, url: "https://example.com/", title: "Test" }) });
    },
    dispatch,
    parsedInputs,
  };
}

describe("live view pointer and touch input", () => {
  it("applies touch-action:none only when the canvas is in control", () => {
    const { html, cv, setState } = mountViewer();
    expect(html).toContain("canvas.control{border-color:#eb459e;cursor:crosshair;touch-action:none");
    expect(cv.classList.contains("control")).toBe(true);
    setState("running");
    expect(cv.classList.contains("control")).toBe(false);
  });

  it("captures mouse drags, flushes the last throttled move, and releases outside the canvas", () => {
    const v = mountViewer();
    // Canvas is 640x400 at (100, 80) -> scale is 2x onto 1280x800 viewport.
    v.dispatch("pointerdown", { pointerId: 7, pointerType: "mouse", clientX: 150, clientY: 130, button: 0, buttons: 1 });
    expect(v.captures.has(7)).toBe(true);

    // Move within 33 ms throttle window, then drag outside the right edge of the canvas.
    v.advanceTime(10);
    v.dispatch("pointermove", { pointerId: 7, pointerType: "mouse", clientX: 300, clientY: 130, buttons: 1 });
    v.advanceTime(10);
    v.dispatch("pointermove", { pointerId: 7, pointerType: "mouse", clientX: 800, clientY: 130, buttons: 1 });
    v.advanceTime(5);
    v.dispatch("pointerup", { pointerId: 7, pointerType: "mouse", clientX: 800, clientY: 130, button: 0, buttons: 0 });
    // Subsequent lostpointercapture after pointerup must not emit a duplicate release.
    v.dispatch("lostpointercapture", { pointerId: 7, pointerType: "mouse" });

    expect(v.captures.has(7)).toBe(false);
    const events = v.parsedInputs();
    expect(events).toEqual([
      expect.objectContaining({ t: "mouse", type: "mousePressed", x: 100, y: 100, button: "left", buttons: 1, clickCount: 1 }),
      expect.objectContaining({ t: "mouse", type: "mouseMoved", x: 1280, y: 100, button: "left", buttons: 1 }),
      expect.objectContaining({ t: "mouse", type: "mouseReleased", x: 1280, y: 100, button: "left", buttons: 0, clickCount: 1 }),
    ]);
  });

  it("releases an active drag on pointercancel or lostpointercapture", () => {
    const v = mountViewer();
    v.dispatch("pointerdown", { pointerId: 3, pointerType: "mouse", clientX: 200, clientY: 180, button: 0, buttons: 1 });
    v.advanceTime(10);
    v.dispatch("pointermove", { pointerId: 3, pointerType: "mouse", clientX: 260, clientY: 180, buttons: 1 });
    v.dispatch("lostpointercapture", { pointerId: 3, pointerType: "mouse" });

    expect(v.parsedInputs().map((e) => (e.t === "mouse" ? [e.type, e.x, e.button, e.buttons] : e.t))).toEqual([
      ["mousePressed", 200, "left", 1],
      ["mouseMoved", 320, "left", 1],
      ["mouseReleased", 320, "left", 0],
    ]);
  });

  it("forwards touch drags as move, press, drag moves and release", () => {
    const v = mountViewer();
    v.dispatch("pointerdown", { pointerId: 11, pointerType: "touch", clientX: 160, clientY: 180, button: 0, buttons: 1 });
    v.advanceTime(40);
    v.dispatch("pointermove", { pointerId: 11, pointerType: "touch", clientX: 260, clientY: 180, buttons: 1 });
    v.advanceTime(10);
    v.dispatch("pointermove", { pointerId: 11, pointerType: "touch", clientX: 310, clientY: 180, buttons: 1 });
    v.dispatch("pointerup", { pointerId: 11, pointerType: "touch", clientX: 310, clientY: 180, button: 0, buttons: 0 });

    expect(v.parsedInputs().map((e) => (e.t === "mouse" ? [e.type, e.x, e.y, e.button, e.buttons] : e.t))).toEqual([
      ["mouseMoved", 120, 200, "none", 0],
      ["mousePressed", 120, 200, "left", 1],
      ["mouseMoved", 320, 200, "left", 1],
      ["mouseMoved", 420, 200, "left", 1],
      ["mouseReleased", 420, 200, "left", 0],
    ]);
  });

  it("turns two-finger touch movement into mouseWheel without sticking a drag", () => {
    const v = mountViewer();
    v.dispatch("pointerdown", { pointerId: 21, pointerType: "touch", clientX: 200, clientY: 200, button: 0, buttons: 1 });
    v.dispatch("pointerdown", { pointerId: 22, pointerType: "touch", clientX: 240, clientY: 200, button: 0, buttons: 1 });
    v.dispatch("pointermove", { pointerId: 21, pointerType: "touch", clientX: 200, clientY: 170, buttons: 1 });
    v.dispatch("pointermove", { pointerId: 22, pointerType: "touch", clientX: 240, clientY: 170, buttons: 1 });
    v.dispatch("pointerup", { pointerId: 22, pointerType: "touch", clientX: 240, clientY: 170, button: 0, buttons: 0 });
    // Lifting one finger first must not start a drag while the remaining finger moves.
    v.dispatch("pointermove", { pointerId: 21, pointerType: "touch", clientX: 200, clientY: 150, buttons: 1 });
    v.dispatch("pointerup", { pointerId: 21, pointerType: "touch", clientX: 200, clientY: 150, button: 0, buttons: 0 });

    const inputs = v.parsedInputs();
    const wheels = inputs.filter((e) => e.t === "mouse" && e.type === "mouseWheel");
    expect(wheels.length).toBeGreaterThan(0);
    const totalDy = wheels.reduce((sum, e) => sum + (e.t === "mouse" ? e.deltaY : 0), 0);
    expect(totalDy).toBeGreaterThan(0);
    // A press and a release would click what is below the first finger.
    expect(inputs.filter((e) => e.t === "mouse" && e.type !== "mouseWheel")).toEqual([]);
  });

  const types = (v: ReturnType<typeof mountViewer>) => v.parsedInputs().map((e) => (e.t === "mouse" ? e.type : e.t));
  const finger = (pointerId: number, clientX: number) => ({ pointerId, pointerType: "touch", clientX, clientY: 200, button: 0, buttons: 1 });

  it("clicks on a tap, and presses for a finger that stays where it is", () => {
    const v = mountViewer();
    v.dispatch("pointerdown", finger(31, 200));
    v.dispatch("pointermove", finger(31, 202)); // a finger is never quite still
    expect(types(v)).toEqual([]);
    v.dispatch("pointerup", { ...finger(31, 202), buttons: 0 });
    expect(types(v)).toEqual(["mouseMoved", "mousePressed", "mouseMoved", "mouseReleased"]);

    const held = mountViewer();
    held.dispatch("pointerdown", finger(32, 200));
    held.wait();
    expect(types(held)).toEqual(["mouseMoved", "mousePressed"]);
    held.dispatch("pointerdown", finger(33, 300));
    expect(types(held)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
  });

  it("does nothing for a touch that the system takes away, or after control has ended", () => {
    const v = mountViewer();
    v.dispatch("pointerdown", finger(41, 200));
    v.dispatch("pointercancel", { ...finger(41, 200), buttons: 0 });
    v.wait();
    v.dispatch("pointerdown", finger(42, 200));
    v.setState("running");
    v.setState("human-control");
    v.wait();
    expect(types(v)).toEqual([]);
  });

  it("reads press coordinates before focusing and focuses with preventScroll", () => {
    const v = mountViewer();
    v.setShiftTopOnFocus(-40);
    v.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", clientX: 150, clientY: 130, button: 0, buttons: 1 });

    expect(v.focusCalls).toEqual([{ preventScroll: true }]);
    expect(v.parsedInputs()[0]).toMatchObject({ t: "mouse", type: "mousePressed", x: 100, y: 100 });
  });

  it("tracks double-click and triple-click counts and preserves right-click, wheel and typing", () => {
    const v = mountViewer();
    for (let i = 0; i < 3; i++) {
      v.advanceTime(120);
      v.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", clientX: 160, clientY: 140, button: 0, buttons: 1, detail: 0 });
      v.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 160, clientY: 140, button: 0, buttons: 0, detail: 0 });
    }
    v.advanceTime(600);
    v.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", clientX: 160, clientY: 140, button: 2, buttons: 2 });
    v.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 160, clientY: 140, button: 2, buttons: 0 });
    v.dispatch("wheel", { clientX: 160, clientY: 140, deltaX: 0, deltaY: 120 });
    v.dispatch("keydown", { key: "a", code: "KeyA", keyCode: 65 });
    v.dispatch("keyup", { key: "a", code: "KeyA", keyCode: 65 });

    const inputs = v.parsedInputs();
    const clickCounts = inputs
      .filter((e) => e.t === "mouse" && (e.type === "mousePressed" || e.type === "mouseReleased") && e.button === "left")
      .map((e) => (e.t === "mouse" ? e.clickCount : 0));
    expect(clickCounts).toEqual([1, 1, 2, 2, 3, 3]);
    expect(inputs).toContainEqual(expect.objectContaining({ t: "mouse", type: "mousePressed", button: "right", clickCount: 1 }));
    expect(inputs).toContainEqual(expect.objectContaining({ t: "mouse", type: "mouseReleased", button: "right", clickCount: 1 }));
    expect(inputs).toContainEqual(expect.objectContaining({ t: "mouse", type: "mouseWheel", deltaY: 120 }));
    expect(inputs).toContainEqual(expect.objectContaining({ t: "key", type: "keyDown", key: "a", text: "a" }));
  });
});
