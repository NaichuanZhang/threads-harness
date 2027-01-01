import { describe, it, expect, beforeAll } from "vitest";
import { handleDiscordTool, setDiscordClient } from "../../src/agent/tools.js";
import { initDb } from "../../src/db/index.js";
import {
  createQuestion,
  encodeQuestionCustomId,
  encodeQuestionSelectCustomId,
  parseQuestionCustomId,
  waitForAnswer,
  resolveQuestion,
  resolveQuestionByIndex,
  findLiveQuestionForMessage,
  getQuestion,
  expireStalePendingQuestions,
  liveQuestionCount,
  noAnswerNote,
  cancelQuestionsFor,
} from "../../src/agent/questions.js";
import { threadEvents } from "../../src/shared/thread-events.js";

beforeAll(() => {
  initDb();
});

describe("question customId encoding", () => {
  it("round-trips a button customId", () => {
    const id = encodeQuestionCustomId("abc123", 2);
    expect(id).toBe("q:abc123:2");
    expect(parseQuestionCustomId(id)).toEqual({
      questionId: "abc123",
      optionIndex: 2,
    });
  });

  it("round-trips a select customId", () => {
    const id = encodeQuestionSelectCustomId("abc123");
    expect(parseQuestionCustomId(id)).toEqual({
      questionId: "abc123",
      optionIndex: null,
    });
  });

  it("stays under Discord's 100-char customId limit", () => {
    expect(encodeQuestionCustomId("a".repeat(16), 4).length).toBeLessThan(100);
  });

  it("ignores unrelated customIds", () => {
    expect(parseQuestionCustomId("some-button")).toBeNull();
    expect(parseQuestionCustomId("q:abc")).toBeNull();
    expect(parseQuestionCustomId("x:abc:1")).toBeNull();
    expect(parseQuestionCustomId("q::1")).toBeNull();
  });
});

describe("answering questions", () => {
  it("resolves a waiting question by button index", async () => {
    const q = createQuestion({
      channelId: "chan-1",
      userId: "user-1",
      question: "Ship it?",
      options: ["Yes", "No"],
    });
    const pending = waitForAnswer(q, 10);
    // Waiter must be live before the answer arrives
    expect(liveQuestionCount()).toBeGreaterThan(0);
    expect(resolveQuestionByIndex(q.id, 1, "button")).toBe("No");
    await expect(pending).resolves.toEqual({ answer: "No", source: "button" });
    const row = getQuestion(q.id);
    expect(row?.status).toBe("answered");
    expect(row?.answer).toBe("No");
  });

  it("takes several options when more than one was picked", async () => {
    const q = createQuestion({ channelId: "chan-1b", question: "Which days?", options: ["Mon", "Tue", "Wed"] });
    const pending = waitForAnswer(q, 10);
    expect(resolveQuestionByIndex(q.id, [], "select")).toBeNull();
    expect(resolveQuestionByIndex(q.id, [0, 7], "select")).toBeNull();
    expect(resolveQuestionByIndex(q.id, [0, 2], "select")).toBe("Mon, Wed");
    await expect(pending).resolves.toEqual({ answer: "Mon, Wed", source: "select" });
  });

  it("rejects an out-of-range option index", async () => {
    const q = createQuestion({
      channelId: "chan-2",
      question: "Pick",
      options: ["A"],
    });
    const pending = waitForAnswer(q, 10);
    expect(resolveQuestionByIndex(q.id, 5, "button")).toBeNull();
    expect(resolveQuestion(q.id, "A", "message")).toBe("A");
    await expect(pending).resolves.toEqual({ answer: "A", source: "message" });
  });

  it("finds a live question for a free-text reply from the same user", async () => {
    const q = createQuestion({
      channelId: "chan-3",
      userId: "user-3",
      question: "What name?",
    });
    const pending = waitForAnswer(q, 10);
    expect(findLiveQuestionForMessage("chan-3", "other-user")).toBeNull();
    expect(findLiveQuestionForMessage("other-chan", "user-3")).toBeNull();
    const found = findLiveQuestionForMessage("chan-3", "user-3");
    expect(found?.id).toBe(q.id);
    expect(found?.options).toEqual([]);
    resolveQuestion(q.id, "widget", "message");
    await expect(pending).resolves.toEqual({
      answer: "widget",
      source: "message",
    });
  });

  it("times out and refuses late answers", async () => {
    const q = createQuestion({
      channelId: "chan-4",
      question: "Still there?",
      options: ["Yep"],
    });
    await expect(waitForAnswer(q, 1)).resolves.toBeNull();
    expect(getQuestion(q.id)?.status).toBe("timeout");
    expect(resolveQuestion(q.id, "Yep", "button")).toBeNull();
    expect(findLiveQuestionForMessage("chan-4", "anyone")).toBeNull();
  });
});

describe("whoever listens", () => {
  it("hears once how each question ended", async () => {
    const heard: string[] = [];
    const note = ({ askedIn, how }: { askedIn: string; how: string }) => void heard.push(`${askedIn} ${how}`);
    threadEvents.on("settled", note);
    const ask = (channelId: string) => createQuestion({ channelId, userId: "user-1", question: "Ship it?", options: ["Yes", "No"] });
    try {
      const [answered, late, stopped] = ["100000000000000041", "100000000000000042", "100000000000000043"].map(ask);
      const waiting = [waitForAnswer(answered, 60), waitForAnswer(late, 1), waitForAnswer(stopped, 60)];
      resolveQuestionByIndex(answered.id, [0], "button");
      expect(resolveQuestion(answered.id, "No", "button")).toBeNull();
      cancelQuestionsFor("100000000000000043");
      await Promise.all(waiting);
      expect(heard).toEqual(["100000000000000041 answered", "100000000000000043 cancelled", "100000000000000042 timeout"]);
    } finally {
      threadEvents.off("settled", note);
    }
  });
});

describe("a card that Discord has not confirmed yet", () => {
  const PERSON = "100000000000000001";

  /** Asks with ask_user. `whilePosting` runs when people can see the card and the bot does not know it yet. */
  function ask(channel_id: string, whilePosting: (questionId: string) => unknown, wait_seconds = 10) {
    const send = async ({ components }: { components: Array<{ toJSON(): any }> }) => {
      await whilePosting(parseQuestionCustomId(components[0]!.toJSON().components[0].custom_id)!.questionId);
      return { id: "100000000000000009", edit: async () => undefined };
    };
    setDiscordClient({ channels: { fetch: async () => ({ send }) } });
    const input = { channel_id, user_id: PERSON, question: "Which color?", options: ["Red", "Blue"], wait_seconds };
    return handleDiscordTool("ask_user", input).then((result) => JSON.parse(result));
  }

  it("takes a click", async () => {
    let taken: string | null = null;
    const result = await ask("chan-6", (id) => (taken = resolveQuestionByIndex(id, 1, "button")));
    expect(taken).toBe("Blue");
    expect(result).toMatchObject({ answered: true, answer: "Blue", answer_source: "button" });
    expect(getQuestion(result.question_id)).toMatchObject({ status: "answered", message_id: "100000000000000009" });
  });

  it("is not answered by a message, which was typed before anybody saw it", async () => {
    let early: unknown;
    const asked = ask("chan-7", () => (early = findLiveQuestionForMessage("chan-7", PERSON)));
    await expect.poll(() => findLiveQuestionForMessage("chan-7", PERSON)).not.toBeNull();
    expect(early).toBeNull();
    resolveQuestion(findLiveQuestionForMessage("chan-7", PERSON)!.id, "Green", "message");
    expect(await asked).toMatchObject({ answered: true, answer: "Green" });
  });

  it("does not use up the time to answer", async () => {
    const asked = ask("chan-8", () => new Promise((posted) => setTimeout(posted, 1200)), 1);
    await expect.poll(() => findLiveQuestionForMessage("chan-8", PERSON), { timeout: 3000 }).not.toBeNull();
    resolveQuestion(findLiveQuestionForMessage("chan-8", PERSON)!.id, "Red", "message");
    expect(await asked).toMatchObject({ answered: true, answer: "Red" });
  });

  it("does not take silence for a yes", async () => {
    const { note, ...result } = await ask("chan-10", () => undefined, 1);
    expect(result).toMatchObject({ answered: false, status: "timeout" });
    expect(note).toBe(noAnswerNote(1));
    expect(note).toContain("not a yes");
    expect(note).not.toMatch(/proceed|assum/);
  });

  it("leaves nothing waiting when Discord refuses it", async () => {
    const before = liveQuestionCount();
    let id = "";
    const result = await ask("chan-9", (questionId) => {
      id = questionId;
      throw new Error("Missing Permissions");
    });
    expect(result.error).toContain("Missing Permissions");
    expect(liveQuestionCount()).toBe(before);
    expect(getQuestion(id)?.status).toBe("cancelled");
  });
});

describe("startup cleanup", () => {
  it("expires questions left pending by a previous process", () => {
    const q = createQuestion({ channelId: "chan-5", question: "orphan?" });
    expect(getQuestion(q.id)?.status).toBe("pending");
    expireStalePendingQuestions();
    expect(getQuestion(q.id)?.status).toBe("expired");
  });
});
