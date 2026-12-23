import { describe, it, expect } from "vitest";
import { decideTurnModel, normalizeModelId } from "../../src/sdk/turn-model.js";

const NEW = "anthropic.claude-opus-5-6";

describe("decideTurnModel", () => {
  it("is not a failover on a resumed thread after a model switch", () => {
    // modelUsage would say opus-5-5 (old history); the turn's replies were 5-6.
    const d = decideTurnModel({
      activeModel: NEW,
      turnModels: ["claude-opus-5-6", "claude-opus-5-6"],
      usageModel: "anthropic.claude-opus-5-5",
    });
    expect(d).toEqual({ model: NEW, failoverFrom: null });
  });

  it("reports a genuine failover", () => {
    const d = decideTurnModel({
      activeModel: NEW,
      turnModels: ["claude-opus-5-6", "claude-opus-5-5"],
      usageModel: null,
    });
    expect(d.failoverFrom).toBe(NEW);
    expect(d.model).toBe("claude-opus-5-5");
  });

  it("ignores models used only by subagents (they are not in turnModels)", () => {
    const d = decideTurnModel({
      activeModel: NEW,
      turnModels: ["claude-opus-5-6"],
      usageModel: "anthropic.claude-haiku-5-5",
    });
    expect(d.failoverFrom).toBeNull();
  });

  it("makes no failover claim without main-agent replies", () => {
    const d = decideTurnModel({ activeModel: NEW, turnModels: [], usageModel: "x" });
    expect(d).toEqual({ model: NEW, failoverFrom: null });
    expect(decideTurnModel({ activeModel: null, turnModels: [], usageModel: null }).model).toBe("sdk");
  });

  it("normalizes provider prefixes", () => {
    expect(normalizeModelId("anthropic.claude-opus-5-6")).toBe("claude-opus-5-6");
    expect(normalizeModelId("claude-opus-5-6")).toBe("claude-opus-5-6");
  });
});
