// The ask_form tool, from the card to the answers, with interactions built the way Discord sends them.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, ComponentType, LabelBuilder, ModalBuilder, ModalSubmitInteraction } from "discord.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { askForm } from "../../src/agent/ask-form.js";
import { formSchema, parseFormCustomId, renderFormModal, type FormField } from "../../src/agent/forms.js";
import { cancelQuestionsFor, encodeQuestionCustomId, liveQuestionCount, noAnswerNote, parseQuestionCustomId, resolveQuestion } from "../../src/agent/questions.js";
import { handleFormInteraction } from "../../src/bot/form-interactions.js";
import { initDb } from "../../src/db/index.js";

beforeAll(() => initDb());
afterEach(() => vi.unstubAllGlobals());

const CHANNEL = "100000000000000001";
const PERSON = { id: "100000000000000002", username: "someone", discriminator: "0", avatar: null, global_name: "Someone" };

const EVERY_TYPE: FormField[] = [
  { label: "Name", type: "text" },
  { label: "Story", type: "paragraph", required: false, hint: "As long as you like" },
  { label: "Color", type: "choice", options: ["Red", "Blue"] },
  { label: "Days", type: "choices", options: ["Mon", "Tue", "Wed"] },
  { label: "Urgent", type: "checkbox" },
  { label: "Logs", type: "files" },
  { label: "Owner", type: "user" },
  { label: "Team", type: "role", required: false },
  { label: "Where", type: "channel" },
  { label: "Paint", type: "color" },
  { label: "City", type: "choice", options: Array.from({ length: 12 }, (_, i) => `City ${i}`) },
  { label: "Cities", type: "choices", options: Array.from({ length: 12 }, (_, i) => `City ${i}`) },
  { label: "Only", type: "choice", options: ["This one"] },
];

/** Posts nothing: keeps what the tool sent and edited. */
function discordWith() {
  const card = { id: "100000000000000009", edit: vi.fn(async (_payload: any) => undefined) };
  const send = vi.fn(async (_payload: any) => card);
  return { client: { channels: { fetch: async () => ({ send }) } }, send, card };
}

function ask(fields: FormField[], extra: Record<string, unknown> = {}) {
  const discord = discordWith();
  const result = askForm(discord.client, { title: "A form", fields, channel_id: CHANNEL, user_id: PERSON.id, ...extra });
  return { ...discord, result };
}

async function questionIdOf(send: ReturnType<typeof discordWith>["send"]): Promise<string> {
  await vi.waitFor(() => expect(liveQuestionCount()).toBe(1));
  return parseFormCustomId(send.mock.calls[0][0].components[0].components[0].custom_id)!.questionId;
}

/** What Discord sends when the form is sent in. `inputs` are the parts inside the labels. */
function submission(questionId: string, inputs: Record<string, unknown>[], resolved: Record<string, unknown> = {}) {
  const client = new Client({ intents: [] });
  const raw = {
    id: "100000000000000010", application_id: "100000000000000011", type: 5, token: "t", version: 1, locale: "en-US",
    channel_id: CHANNEL, context: 1, entitlements: [], authorizing_integration_owners: {}, attachment_size_limit: 1, app_permissions: "0",
    user: PERSON,
    message: { id: "100000000000000009", channel_id: CHANNEL, author: PERSON, content: "", embeds: [], attachments: [], components: [], mentions: [], mention_roles: [], timestamp: new Date().toISOString(), edited_timestamp: null, type: 0, flags: 0, tts: false, pinned: false, mention_everyone: false },
    data: { custom_id: `q:${questionId}:form`, components: inputs.map((component, i) => ({ type: ComponentType.Label, id: i + 1, component: { id: 50 + i, custom_id: `f${i}`, ...component } })), resolved },
  };
  const interaction = new (ModalSubmitInteraction as any)(client, raw) as ModalSubmitInteraction;
  const update = vi.fn(async (_card: any) => undefined);
  const reply = vi.fn(async (_message: any) => undefined);
  Object.assign(interaction, { update, reply });
  return { interaction, update, reply };
}

describe("the pop-up", () => {
  it("is one Discord accepts, for every type of field", () => {
    for (const field of EVERY_TYPE) {
      const modal = renderFormModal({ title: "A form", fields: [field] }, "abc");
      // discord.js checks lengths and counts the way Discord documents them.
      for (const label of modal.components) expect(() => new LabelBuilder(label as never).toJSON(), field.label).not.toThrow();
      expect(() => new ModalBuilder(modal as never).toJSON(), field.label).not.toThrow();
    }
  });

  it("shows few choices open and many in a menu", () => {
    const typeOf = (label: string) => {
      const field = EVERY_TYPE.find((f) => f.label === label)!;
      return renderFormModal({ title: "A form", fields: [field] }, "abc").components[0].component.type;
    };
    expect(typeOf("Color")).toBe(ComponentType.RadioGroup);
    expect(typeOf("City")).toBe(ComponentType.StringSelect);
    expect(typeOf("Only")).toBe(ComponentType.StringSelect); // Radio buttons need two.
    expect(typeOf("Days")).toBe(ComponentType.CheckboxGroup);
    expect(typeOf("Cities")).toBe(ComponentType.StringSelect);
  });

  it("refuses what Discord would refuse", () => {
    const bad = (fields: unknown[], title = "A form") => formSchema.safeParse({ title, fields }).success;
    expect(bad([{ label: "x", type: "text" }])).toBe(true);
    expect(bad([])).toBe(false);
    expect(bad(Array(6).fill({ label: "x", type: "text" }))).toBe(false);
    expect(bad([{ label: "x".repeat(46), type: "text" }])).toBe(false);
    expect(bad([{ label: "x", type: "choice" }])).toBe(false);
    expect(bad([{ label: "x", type: "text" }], "x".repeat(46))).toBe(false);
  });
});

describe("custom ids", () => {
  it("do not mix with those of ask_user", () => {
    expect(parseFormCustomId("q:abc:open")).toEqual({ questionId: "abc", action: "open" });
    expect(parseFormCustomId(encodeQuestionCustomId("abc", 1))).toBeNull();
    expect(parseFormCustomId("q:abc:select")).toBeNull();
    expect(parseQuestionCustomId("q:abc:open")).toBeNull();
    expect(parseQuestionCustomId("q:abc:form")).toBeNull();
  });
});

describe("asking", () => {
  it("posts a card that names and mentions, and opens the form from its button", async () => {
    const { send, result } = ask([{ label: "Name", type: "text" }, { label: "Story", type: "paragraph", required: false }], { text: "For the badge." });
    const id = await questionIdOf(send);
    const card = send.mock.calls[0][0];
    expect(card.content).toBe(`<@${PERSON.id}>`);
    expect(card.embeds[0].description).toBe("For the badge.\n\n• Name\n• Story (optional)");

    const showModal = vi.fn(async (_modal: any) => undefined);
    await handleFormInteraction({ isButton: () => true, showModal } as never, id);
    expect(showModal.mock.calls[0][0]).toMatchObject({ custom_id: `q:${id}:form`, title: "A form" });

    cancelQuestionsFor(CHANNEL);
    await expect(result).resolves.toMatchObject({ answered: false, status: "cancelled" });
  });

  it("hands back every kind of answer", async () => {
    const folder = mkdtempSync(join(tmpdir(), "form-"));
    vi.stubGlobal("fetch", async () => new Response("boom\n"));
    try {
      const first = ask(EVERY_TYPE.slice(0, 5));
      const one = submission(await questionIdOf(first.send), [
        { type: 4, value: " Ada " }, { type: 4, value: "" }, { type: 21, value: "1" }, { type: 22, values: ["0", "2"] }, { type: 23, value: true },
      ]);
      await handleFormInteraction(one.interaction, parseFormCustomId(one.interaction.customId)!.questionId);
      expect((await first.result).answers).toEqual([
        { label: "Name", value: "Ada" }, { label: "Story", value: null }, { label: "Color", value: "Blue" },
        { label: "Days", value: ["Mon", "Wed"] }, { label: "Urgent", value: true },
      ]);
      // The card says what was entered, and has no button any more.
      const closed = one.update.mock.calls[0][0];
      expect(closed.components).toEqual([]);
      expect(closed.embeds[0].fields.map((f: { value: string }) => f.value)).toEqual(["Ada", "—", "Blue", "Mon, Wed", "Yes"]);
      expect(first.card.edit).not.toHaveBeenCalled();

      const second = ask(EVERY_TYPE.slice(5, 10), { session_dir: folder });
      const user = "100000000000000003", channel = "100000000000000004", file = "100000000000000005";
      const two = submission(await questionIdOf(second.send), [
        { type: 19, values: [file] }, { type: 5, values: [user] }, { type: 6, values: [] }, { type: 8, values: [channel] }, { type: 28, value: 0x00ff10 },
      ], {
        attachments: { [file]: { id: file, filename: "app.log", size: 5, url: "https://example.com/app.log", proxy_url: "https://example.com/app.log", content_type: "text/plain" } },
        users: { [user]: { ...PERSON, id: user, username: "ada" } },
        channels: { [channel]: { id: channel, name: "general", type: 0, permissions: "0" } },
      });
      await handleFormInteraction(two.interaction, parseFormCustomId(two.interaction.customId)!.questionId);
      const answers = (await second.result).answers as { value: unknown }[];
      const [saved] = answers[0].value as string[];
      expect(saved.startsWith(join(folder, "inbox"))).toBe(true);
      expect(readFileSync(saved, "utf8")).toBe("boom\n");
      expect(answers.slice(1)).toEqual([
        { label: "Owner", value: `<@${user}> (ada)` }, { label: "Team", value: null },
        { label: "Where", value: `<#${channel}> (general)` }, { label: "Paint", value: "#00ff10" },
      ]);

      const third = ask(EVERY_TYPE.slice(10));
      const three = submission(await questionIdOf(third.send), [{ type: 3, values: ["11"] }, { type: 3, values: ["0", "11"] }, { type: 3, values: ["0"] }]);
      await handleFormInteraction(three.interaction, parseFormCustomId(three.interaction.customId)!.questionId);
      expect(((await third.result).answers as { value: unknown }[]).map((a) => a.value)).toEqual(["City 11", ["City 0", "City 11"], "This one"]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      expect(existsSync(folder)).toBe(false);
    }
  });

  it("takes a form that is sent in before Discord has confirmed the card", async () => {
    const discord = discordWith();
    discord.send.mockImplementationOnce(async (payload) => {
      const { questionId } = parseFormCustomId(payload.components[0].components[0].custom_id)!;
      await handleFormInteraction(submission(questionId, [{ type: 4, value: "Ada" }]).interaction, questionId);
      return discord.card;
    });
    const result = await askForm(discord.client, { title: "A form", fields: [{ label: "Name", type: "text" }], channel_id: CHANNEL, wait_seconds: 1 });
    expect(result).toMatchObject({ answered: true, answers: [{ label: "Name", value: "Ada" }] });
    expect(discord.card.edit).not.toHaveBeenCalled();
  });

  it("takes a typed reply instead of the form", async () => {
    const { send, card, result } = ask([{ label: "Name", type: "text" }]);
    resolveQuestion(await questionIdOf(send), "just call me Ada", "message");
    await expect(result).resolves.toMatchObject({ answered: true, answer: "just call me Ada" });
    expect(card.edit.mock.calls[0][0]).toMatchObject({ components: [], embeds: [{ footer: { text: "✅ Answered with a message" } }] });
  });

  it("gives somebody who was too late their text back", async () => {
    const { send, card, result } = ask([{ label: "Name", type: "text" }], { wait_seconds: 1 });
    const id = await questionIdOf(send);
    await expect(result).resolves.toMatchObject({ answered: false, status: "timeout", note: noAnswerNote(1) });
    expect(card.edit.mock.calls[0][0].components).toEqual([]);
    const late = submission(id, [{ type: 4, value: "a long story" }]);
    await handleFormInteraction(late.interaction, id);
    expect(late.update).not.toHaveBeenCalled();
    expect(late.reply.mock.calls[0][0]).toMatchObject({ ephemeral: true, content: expect.stringContaining("a long story") });

    const longer = submission(id, [{ type: 4, value: "x".repeat(4000) }]);
    await handleFormInteraction(longer.interaction, id);
    const { content, files } = longer.reply.mock.calls[0][0];
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(files[0].attachment.toString()).toBe("x".repeat(4000));
  });

  it("keeps the closed card within what Discord takes", async () => {
    const fields = Array.from({ length: 5 }, (_, i): FormField => ({ label: `${i}`.padEnd(45, "l"), type: "paragraph" }));
    const { send, result } = ask(fields, { title: "t".repeat(45), text: "x".repeat(2000) });
    const long = submission(await questionIdOf(send), fields.map(() => ({ type: 4, value: "y".repeat(4000) })));
    await handleFormInteraction(long.interaction, parseFormCustomId(long.interaction.customId)!.questionId);
    const [embed] = long.update.mock.calls[0][0].embeds;
    const all = [embed.title, embed.description, embed.footer.text, ...embed.fields.flatMap((f: { name: string; value: string }) => [f.name, f.value])];
    expect(all.join("").length).toBeLessThanOrEqual(6000);
    // The agent gets all of it.
    expect(((await result).answers as { value: string }[]).every((a) => a.value.length === 4000)).toBe(true);
  });

  it("says what is wrong with a form that cannot be shown, and asks nothing", async () => {
    const { send, result } = ask([{ label: "Pick", type: "choice" }]);
    await expect(result).resolves.toMatchObject({ error: expect.stringContaining("needs options") });
    expect(send).not.toHaveBeenCalled();
  });
});
