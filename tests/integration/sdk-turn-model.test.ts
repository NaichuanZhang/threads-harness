import { describe, it, expect } from "vitest";
import { decideTurnModel } from "../../src/sdk/turn-model.js";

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

  it("is not a failover when the model was changed during the turn", () => {
    const changed = { activeModel: "claude-sonnet-5-5", earlierModels: [NEW], usageModel: null };
    const on = (...turnModels: string[]) => decideTurnModel({ ...changed, turnModels });
    expect(on("claude-opus-5-6", "claude-sonnet-5-5")).toEqual({ model: "claude-sonnet-5-5", failoverFrom: null });
    expect(on("claude-opus-5-6")).toEqual({ model: NEW, failoverFrom: null });
    expect(on("claude-opus-5-6", "claude-haiku-5-5")).toEqual({ model: "claude-haiku-5-5", failoverFrom: "claude-sonnet-5-5" });
  });

  const failoverFrom = (activeModel: string, reply: string) =>
    decideTurnModel({ activeModel, turnModels: [reply], usageModel: null }).failoverFrom;

  it.each([
    ["a dated id", "claude-opus-5-5", "claude-opus-5-5-20250929"],
    ["a dated id of an older name", "claude-3-5-sonnet", "claude-3-5-sonnet-20241022"],
    ["a date after @", "claude-haiku-4-5", "claude-haiku-4-5@20251001"],
    ["a region prefix", "claude-opus-5-5", "global.anthropic.claude-opus-5-5-20250929-v1:0"],
    ["another region", "us.anthropic.claude-opus-5-5", "eu.anthropic.claude-opus-5-5"],
    ["a -1m suffix", "bedrock-claude-opus-5-1m", "claude-opus-5"],
    ["a [1m] suffix", "claude-opus-5-5[1m]", "claude-opus-5-5"],
    ["a version with a dot", "anthropic/claude-opus-5.5", "claude-opus-5-5"],
    ["an alias without a version", "my-opus", "claude-opus-5-5"],
  ])("is not a failover when the reply names the same model with %s", (_what, started, reply) => {
    expect(decideTurnModel({ activeModel: started, turnModels: [reply], usageModel: null })).toEqual({
      model: started,
      failoverFrom: null,
    });
    expect(failoverFrom(reply, started)).toBeNull();
  });

  it("makes no failover claim about an id it cannot read", () => {
    expect(failoverFrom("team-default", "claude-opus-5-5")).toBeNull();
    expect(failoverFrom("claude-opus-5-5", "<synthetic>")).toBeNull();
    expect(failoverFrom("local-model", "some-other-model")).toBeNull();
  });

  it.each([
    ["another version", "claude-opus-5-5[1m]", "us.anthropic.claude-opus-5-20250805-v1:0"],
    ["another family", "global.anthropic.claude-opus-5-5", "claude-sonnet-5-5-20250929"],
    ["another family behind an alias", "my-opus", "claude-sonnet-5-5"],
  ])("still reports a failover to %s", (_what, started, reply) => {
    expect(decideTurnModel({ activeModel: started, turnModels: [reply], usageModel: null })).toEqual({
      model: reply,
      failoverFrom: started,
    });
  });
});
