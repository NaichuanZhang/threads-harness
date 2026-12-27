import { describe, expect, it } from "vitest";
import {
  applyThreadModelChoice,
  parseModelPrefix,
  pinnedModel,
  resolveThreadModel,
  restoreThreadModelChoice,
  resolveThreadModelChoice,
} from "../../src/shared/thread-model.js";
import { resolveLocalModelFlag } from "../../src/shared/local-model.js";
import { planSessionModel } from "../../src/shared/model-router.js";

const IDS = [
  "bedrock-claude-opus-5-5",
  "bedrock-claude-opus-5-1",
  "bedrock-claude-sonnet-5-5",
  "bedrock-claude-haiku-5-5",
  "anthropic.claude-fable-5-2",
];

describe("thread model prefix", () => {
  it("parses a leading [token]", () => {
    expect(parseModelPrefix("[local] summarize this")).toEqual({ token: "local", rest: "summarize this" });
    expect(parseModelPrefix("  [opus-5-5]hi")).toEqual({ token: "opus-5-5", rest: "hi" });
    expect(parseModelPrefix("no prefix [local]")).toBeUndefined();
    expect(parseModelPrefix("[a] too short")).toBeUndefined();
    expect(parseModelPrefix("<@&42> @here [local] hi")).toEqual({ token: "local", rest: "hi" });
    expect(parseModelPrefix("<@&42> hi [local]")).toBeUndefined();
  });

  it("takes an effort after the model, and nothing else", () => {
    expect(parseModelPrefix("[opus high] plan it")).toEqual({ token: "opus", effort: "high", rest: "plan it" });
    expect(parseModelPrefix("[opus-5-5  XHigh] plan it")).toEqual({ token: "opus-5-5", effort: "xhigh", rest: "plan it" });
    for (const text of ["[opus fast] plan it", "[high opus] plan it", "[very urgent high] plan it"]) {
      expect(parseModelPrefix(text), text).toBeUndefined();
    }
  });

  it("resolves local, auto, families, short and exact ids", () => {
    expect(resolveThreadModelChoice("local", IDS)).toEqual({ kind: "server", name: "local" });
    expect(resolveThreadModelChoice("auto", IDS)).toEqual({ kind: "auto" });
    expect(resolveThreadModelChoice("opus", IDS)).toEqual({ kind: "model", id: "bedrock-claude-opus-5-5" });
    expect(resolveThreadModelChoice("fable", IDS)).toEqual({ kind: "model", id: "anthropic.claude-fable-5-2" });
    expect(resolveThreadModelChoice("opus-5-1", IDS)).toEqual({ kind: "model", id: "bedrock-claude-opus-5-1" });
    expect(resolveThreadModelChoice("bedrock-claude-sonnet-5-5", IDS)).toEqual({
      kind: "model",
      id: "bedrock-claude-sonnet-5-5",
    });
    expect(resolveThreadModelChoice("opus-5", IDS)).toEqual({ kind: "model", id: "bedrock-claude-opus-5-5" });
  });

  it("leaves unknown tokens alone", () => {
    expect(resolveThreadModelChoice("urgent", IDS)).toBeUndefined();
    expect(resolveThreadModelChoice("gpt-5", IDS)).toBeUndefined();
  });
});

describe("thread model settings", () => {
  it("local sets the local flag and clears a pin", () => {
    const s = applyThreadModelChoice({ threadModel: "x" }, { kind: "server", name: "local" });
    expect(resolveLocalModelFlag(s, undefined)).toBe(true);
    expect(resolveThreadModel(s, undefined)).toBeUndefined();
  });

  it("a model pins it and opts out of a local parent", () => {
    const s = applyThreadModelChoice(undefined, { kind: "model", id: "bedrock-claude-opus-5-5" });
    expect(resolveThreadModel(s, undefined)).toBe("bedrock-claude-opus-5-5");
    expect(resolveLocalModelFlag(s, { localModel: true })).toBe(false);
  });

  it("auto opts out of a local parent without pinning", () => {
    const s = applyThreadModelChoice({ threadModel: "x" }, { kind: "auto" });
    expect(resolveThreadModel(s, undefined)).toBeUndefined();
    expect(resolveLocalModelFlag(s, { localModel: true })).toBe(false);
  });

  it("default leaves both to the channel", () => {
    for (const before of [{ threadModel: "x", localModel: false }, { localModel: "gateway" }]) {
      expect(applyThreadModelChoice({ ...before, effort: "high" }, { kind: "default" })).toEqual({ effort: "high" });
    }
  });

  it("goes back to the choice that was there, and leaves the rest as it is now", () => {
    const now = { threadModel: "y", localModel: false, effort: "high" };
    expect(restoreThreadModelChoice(now, { localModel: true, effort: "low" })).toEqual({ localModel: true, effort: "high" });
    expect(restoreThreadModelChoice(now, { threadModel: "x", localModel: false })).toEqual({ threadModel: "x", localModel: false, effort: "high" });
    expect(restoreThreadModelChoice(now, undefined)).toEqual({ effort: "high" });
  });

  it("does not mutate the input", () => {
    const input = { keep: 1 };
    applyThreadModelChoice(input, { kind: "server", name: "local" });
    expect(input).toEqual({ keep: 1 });
  });
});

describe("pinnedModel", () => {
  it("is the thread's pin, else its channel's", () => {
    expect(pinnedModel({ threadModel: "a" }, { threadModel: "b" })).toBe("a");
    expect(pinnedModel({}, { threadModel: "b" })).toBe("b");
    expect(pinnedModel(undefined, undefined)).toBeUndefined();
  });

  it("is nothing for a local thread", () => {
    expect(pinnedModel({ threadModel: "a", localModel: true }, undefined)).toBeUndefined();
    expect(pinnedModel({ localModel: false }, { threadModel: "b", localModel: true })).toBe("b");
  });
});

describe("router", () => {
  it("stands down for a pinned thread", async () => {
    const plan = await planSessionModel({
      text: "hello",
      channelId: "t1",
      hasLiveSession: false,
      threadModel: "bedrock-claude-opus-5-5",
    });
    // A /model pin or env pin may legitimately win the skip first; either way
    // the router never routes a pinned thread.
    expect(plan.action).toBe("skip");
  });
});
