import { ButtonStyle, ComponentType } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { config } = vi.hoisted(() => ({ config: { current: undefined as unknown } }));
vi.mock("../../src/shared/config.js", async (original) => ({
  ...(await original<typeof import("../../src/shared/config.js")>()),
  getAppConfig: () => config.current,
}));

import { initDb } from "../../src/db/index.js";
import { handleInteraction } from "../../src/bot/commands.js";
import { guestButtonThread, handleGuestButton } from "../../src/guest/buttons.js";

const OPERATOR = "100000000000000001";
const GUEST = "100000000000000002";
const THREAD = "111111111111111111";
const { parseAppConfig } = await vi.importActual<typeof import("../../src/shared/config.js")>("../../src/shared/config.js");
const withThread = (extra: Record<string, unknown> = { buttonCommand: ["/bin/cat"] }) =>
  parseAppConfig({ discord: { operatorUserId: OPERATOR, guestThreads: [{ threadId: THREAD, userIds: [GUEST], promptFile: "p.md", ...extra }] } });

function press(userId: string, customId = "guest:1", channelId = THREAD) {
  const button = (id: string) => ({ type: ComponentType.Button, customId: id, label: id });
  const self = {
    customId, channelId, user: { id: userId },
    message: { id: "5", components: [{ type: ComponentType.ActionRow, components: [button("guest:1"), button("guest:2")] }] },
    isButton: () => true, isAutocomplete: () => false, isRepliable: () => true,
    isStringSelectMenu: () => false, isModalSubmit: () => false, isChatInputCommand: () => false,
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
  };
  return self as typeof self & Parameters<typeof handleGuestButton>[0];
}

const handle = (i: ReturnType<typeof press>, run: ReturnType<typeof vi.fn>) =>
  handleGuestButton(i, guestButtonThread(i)!, run as never);

beforeEach(() => {
  initDb();
  config.current = withThread();
});

describe("guest buttons", () => {
  it("runs the command with trusted ids, then locks the buttons and posts the reply", async () => {
    const run = vi.fn().mockResolvedValue({ ok: true, text: "Got it" });
    const i = press(GUEST);
    await handle(i, run);
    expect(run.mock.calls[0]!.slice(1)).toEqual([{ value: "1" }, { threadId: THREAD, userId: GUEST, messageId: "5" }]);
    const row = i.editReply.mock.calls[0]![0].components[0].toJSON().components;
    expect(row.map((b: { disabled: boolean; style: number }) => [b.disabled, b.style])).toEqual([
      [true, ButtonStyle.Success],
      [true, ButtonStyle.Secondary],
    ]);
    expect(i.followUp).toHaveBeenCalledWith({ content: "Got it", allowedMentions: { parse: [] } });
  });

  it("posts an answer that Discord takes, however much the command prints", async () => {
    for (const [printed, shown] of [["x".repeat(3000), /^x+\n… cut after 2,000 characters$/], [`${"x".repeat(2000)}\\n`, /^x{2000}$/]] as const) {
      config.current = withThread({ buttonCommand: [process.execPath, "-e", `process.stdout.write("${printed}")`] });
      const i = press(GUEST);
      await handleInteraction(i as never);
      const { content } = i.followUp.mock.calls[0]![0];
      expect(content).toMatch(shown);
      expect(content.length).toBeLessThanOrEqual(2000);
    }
  });

  it("does not take the operator's or a stranger's click for the guest's answer", async () => {
    for (const id of [OPERATOR, "100000000000000009"]) {
      const run = vi.fn();
      const i = press(id);
      await handle(i, run);
      expect(run).not.toHaveBeenCalled();
      expect(i.reply.mock.calls[0]![0].ephemeral).toBe(true);
    }
  });

  it("leaves the buttons usable when the command fails, and keeps the reason private", async () => {
    const i = press(GUEST);
    await handle(i, vi.fn().mockResolvedValue({ ok: false, text: "/secret/path broke" }));
    expect(i.editReply).not.toHaveBeenCalled();
    expect(i.followUp.mock.calls[0]![0]).toMatchObject({ ephemeral: true });
    expect(i.followUp.mock.calls[0]![0].content).not.toContain("/secret");
  });

  it("opens a text box, then passes the text on and keeps the buttons open", async () => {
    const run = vi.fn().mockResolvedValue({ ok: true, text: "noted" });
    const open = press(GUEST, "guest-input:note");
    const showModal = vi.fn().mockResolvedValue(undefined);
    Object.assign(open, { showModal, component: { label: "Add a comment" } });
    await handle(open, run);
    expect(run).not.toHaveBeenCalled();
    const modal = showModal.mock.calls[0]![0].toJSON();
    expect(modal).toMatchObject({ custom_id: "guest-input:note", title: "Add a comment" });

    const submit = press(GUEST, "guest-input:note");
    Object.assign(submit, { isButton: () => false, isModalSubmit: () => true, fields: { getTextInputValue: () => " blue, please " } });
    await handle(submit, run);
    expect(run.mock.calls[0]![1]).toEqual({ value: "note", text: "blue, please" });
    expect(submit.editReply).not.toHaveBeenCalled();
    expect(submit.followUp).toHaveBeenCalledWith({ content: "noted", allowedMentions: { parse: [] } });
  });

  it("does not open the text box for anyone else", async () => {
    const i = press(OPERATOR, "guest-input:note");
    const showModal = vi.fn();
    Object.assign(i, { showModal });
    await handle(i, vi.fn());
    expect(showModal).not.toHaveBeenCalled();
    expect(i.reply).toHaveBeenCalled();
  });

  it("runs a double click once", async () => {
    let finish = () => {};
    const run = vi.fn().mockImplementation(() => new Promise((r) => { finish = () => r({ ok: true, text: "" }); }));
    const first = handle(press(GUEST), run);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await handle(press(GUEST, "guest:2"), run);
    finish();
    await first;
    expect(run).toHaveBeenCalledTimes(1);
  });

  describe("menus", () => {
    const pick = (values: string[], userId = GUEST) =>
      Object.assign(press(userId, "guest-select:colors"), { isButton: () => false, isStringSelectMenu: () => true, values });

    it("passes the picked values on and leaves the menu and the buttons open", async () => {
      const run = vi.fn().mockResolvedValue({ ok: true, text: "" });
      const i = pick(["red", "deep blue"]);
      await handle(i, run);
      expect(run.mock.calls[0]![1]).toEqual({ value: "colors", picked: "red\ndeep blue" });
      expect(i.editReply).not.toHaveBeenCalled();
      expect(i.followUp).not.toHaveBeenCalled();
    });

    it("hands the largest pick Discord allows to a real program", async () => {
      config.current = withThread({ buttonCommand: ["/usr/bin/wc", "-c"] });
      const values = Array.from({ length: 25 }, (_, n) => String(n).padStart(100, "x"));
      const i = pick(values);
      await handleGuestButton(i, guestButtonThread(i)!);
      expect(Number(i.followUp.mock.calls[0]![0].content)).toBeGreaterThan(2500);
    });

    it("counts only the listed guests", async () => {
      const run = vi.fn();
      const i = pick(["red"], OPERATOR);
      await handle(i, run);
      expect(run).not.toHaveBeenCalled();
      expect(i.reply.mock.calls[0]![0].ephemeral).toBe(true);
    });

    it("runs a second pick after the first, and ignores a click in between", async () => {
      const finish: (() => void)[] = [];
      const run = vi.fn().mockImplementation(() => new Promise((r) => finish.push(() => r({ ok: true, text: "" }))));
      const first = handle(pick(["red"]), run);
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      const next = pick(["blue"]);
      const second = handle(next, run);
      expect(next.deferUpdate).toHaveBeenCalled();
      await handle(press(GUEST), run);
      expect(run).toHaveBeenCalledTimes(1);
      finish[0]!();
      await first;
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      finish[1]!();
      await second;
      expect(run.mock.calls.map((c) => c[1].picked)).toEqual(["red", "blue"]);
      const after = vi.fn().mockResolvedValue({ ok: true, text: "" });
      await handle(press(GUEST), after);
      expect(after).toHaveBeenCalled();
    });

    /** A click that is still being handled, with two picks made meanwhile. */
    async function picksDuringClick(result: { ok: boolean; text: string }, click = press(GUEST), firstPick = pick(["red"])) {
      let finish = () => {};
      const run = vi.fn().mockResolvedValue({ ok: true, text: "" })
        .mockImplementationOnce(() => new Promise((r) => { finish = () => r(result); }));
      const jobs = [handle(click, run)];
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      jobs.push(handle(firstPick, run), handle(pick(["blue"]), run));
      finish();
      await Promise.allSettled(jobs);
      return run.mock.calls.map((c) => c[1]);
    }

    it("drops the picks that waited for a click, because the click was final", async () => {
      expect(await picksDuringClick({ ok: true, text: "Sent" })).toEqual([{ value: "1" }]);
    });

    it("drops them too when the reply to that click cannot be posted", async () => {
      const click = press(GUEST);
      click.followUp.mockRejectedValue(new Error("Missing Access"));
      expect(await picksDuringClick({ ok: true, text: "Sent" }, click)).toEqual([{ value: "1" }]);
    });

    it("drops the second one too when Discord no longer takes the answer to the first", async () => {
      const late = pick(["red"]);
      late.deferUpdate.mockRejectedValue(new Error("Unknown interaction"));
      expect(await picksDuringClick({ ok: true, text: "" }, press(GUEST), late)).toEqual([{ value: "1" }]);
    });

    it("runs the picks that waited for a click that failed", async () => {
      expect(await picksDuringClick({ ok: false, text: "broke" })).toEqual([
        { value: "1" }, { value: "colors", picked: "red" }, { value: "colors", picked: "blue" },
      ]);
    });

    it("locks the menu with its picks once a button is clicked", async () => {
      const i = press(GUEST);
      const data = {
        type: ComponentType.StringSelect, custom_id: "guest-select:colors", max_values: 2,
        options: [{ label: "Red", value: "red", default: true }, { label: "Blue", value: "blue" }],
      };
      i.message.components.unshift({
        type: ComponentType.ActionRow,
        components: [{ type: ComponentType.StringSelect, data, options: data.options, toJSON: () => data }],
      } as never);
      await handle(i, vi.fn().mockResolvedValue({ ok: true, text: "" }));
      const rows = i.editReply.mock.calls[0]![0].components.map((r: { toJSON(): unknown }) => r.toJSON());
      expect(rows).toHaveLength(2);
      expect(rows[0].components[0]).toMatchObject({ custom_id: "guest-select:colors", disabled: true, options: [{ default: true }, {}] });
    });
  });

  it("stays out of the way when it is not configured, elsewhere, or not a guest button", () => {
    expect(guestButtonThread(press(GUEST, "q:1:1"))).toBeUndefined();
    expect(guestButtonThread(press(GUEST, "guest:1", "222222222222222222"))).toBeUndefined();
    config.current = withThread({});
    expect(guestButtonThread(press(GUEST))).toBeUndefined();
    config.current = parseAppConfig({ discord: { operatorUserId: OPERATOR } });
    expect(guestButtonThread(press(GUEST))).toBeUndefined();
  });

  it("opens nothing else to guests", async () => {
    const other = press(GUEST, "q:1:1");
    await handleInteraction(other);
    expect(other.reply.mock.calls[0]![0].content).toContain("don't have access");
    const guest = press(GUEST);
    await handleInteraction(guest);
    expect(guest.deferUpdate).toHaveBeenCalled();
  });
});
