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
