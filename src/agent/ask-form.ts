// The ask_form tool: posts the card, waits for the form, and hands back what was entered.

import path from "node:path";
import { createLogger } from "../logging/logger.js";
import { saveSdkAttachments } from "../sdk/attachments.js";
import { formSchema, renderClosedFormCard, renderFormCard, type FormAnswer, type FormSpec } from "./forms.js";
import { createQuestion, getQuestion, MAX_WAIT_SECONDS, setQuestionMessageId, waitForAnswer, type AnswerResult, type AskedAside } from "./questions.js";

const log = createLogger("agent");

/** The forms that are waiting, for the button that opens them. Gone after a restart, as the turn that asked is. */
const openForms = new Map<string, FormSpec>();

export const getOpenForm = (questionId: string): FormSpec | undefined => openForms.get(questionId);

type Channel = { send(payload: unknown): Promise<{ id: string; edit(payload: unknown): Promise<unknown> }> };
type Client = { channels: { fetch(id: string): Promise<unknown> } };

export async function askForm(client: Client, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const parsed = formSchema.safeParse(input);
  if (!parsed.success) {
    return { error: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") };
  }
  const form = parsed.data;
  const channelId = String(input.channel_id ?? "");
  const userId = input.user_id ? String(input.user_id) : null;
  const waitSeconds = clampWait(input.wait_seconds);
  const aside = input.aside as AskedAside | undefined;

  const channel = (await client.channels.fetch(channelId)) as Channel | null;
  if (!channel?.send) return { error: `Channel ${channelId} not found or not a text channel` };

  const question = createQuestion({ channelId, userId, question: form.title });
  openForms.set(question.id, form);
  try {
    const card = await channel.send({
      ...renderFormCard(form, question.id, `${aside ? "btw · Press Answer or reply to this message" : "Press Answer or just reply"} · waiting up to ${waitSeconds}s`),
      // A mention in an embed does not notify.
      content: userId ? `<@${userId}>` : undefined,
      allowedMentions: { users: userId ? [userId] : [] },
    });
    setQuestionMessageId(question.id, card.id);
    aside?.onPosted(card.id);

    const answer = await waitForAnswer(question, waitSeconds, String(input.asked_from ?? channelId), aside !== undefined);
    // Whoever sent the form in has had the card updated with it.
    if (!answer?.fields) await closeCard(card, form, closingNote(question.id, answer));
    if (!answer) return noAnswer(question.id, waitSeconds);
    return {
      answered: true,
      answer_source: answer.source,
      ...(answer.fields
        ? { answers: await withSavedFiles(question.id, answer.fields, input.session_dir) }
        : { answer: answer.answer, note: "They replied with a message instead of the form." }),
    };
  } finally {
    openForms.delete(question.id);
  }
}

function clampWait(value: unknown): number {
  const seconds = Math.round(Number(value));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, MAX_WAIT_SECONDS) : MAX_WAIT_SECONDS;
}

const wasCancelled = (questionId: string): boolean => getQuestion(questionId)?.status === "cancelled";

function closingNote(questionId: string, answer: AnswerResult | null): string {
  if (answer) return "✅ Answered with a message";
  return wasCancelled(questionId) ? "⏹️ Cancelled" : "⏳ Timed out — no answer received";
}

function noAnswer(questionId: string, waitSeconds: number): Record<string, unknown> {
  const cancelled = wasCancelled(questionId);
  return {
    answered: false,
    status: cancelled ? "cancelled" : "timeout",
    note: cancelled
      ? "This form was cancelled. Stop and wait for the next message."
      : `No answer within ${waitSeconds}s. Do NOT keep waiting — either proceed with a stated default assumption or tell the user you'll wait for their reply.`,
  };
}

async function closeCard(card: { edit(payload: unknown): Promise<unknown> }, form: FormSpec, footer: string): Promise<void> {
  try {
    await card.edit(renderClosedFormCard(form, footer));
  } catch (err) {
    // The answer counts, also when somebody deleted the card.
    log.warn("Could not close a question form", { error: err instanceof Error ? err.message : String(err) });
  }
}

/** Uploads go into the session's inbox, where the agent can read them. Discord's own links expire. */
async function withSavedFiles(questionId: string, answers: readonly FormAnswer[], sessionDir: unknown) {
  const inboxDir = sessionDir ? path.join(String(sessionDir), "inbox") : undefined;
  return Promise.all(
    answers.map(async ({ files, ...answer }) => {
      if (!files?.length) return answer;
      const { saved, skipped } = await saveSdkAttachments(`form-${questionId}`, files, { inboxDir });
      return { ...answer, value: saved.map((file) => file.path), ...(skipped.length > 0 ? { not_saved: skipped } : {}) };
    }),
  );
}
