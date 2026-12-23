import { afterEach, describe, expect, it, vi } from "vitest";
import { isAutoMergeEnabled } from "../../src/evolution/engine.js";
import { MANUAL_MERGE_NOTE, buildEvolutionInstructions } from "../../src/evolution/instructions.js";

describe("evolution auto-merge", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is off unless explicitly switched on", () => {
    for (const value of [undefined, "", "false", "1", "yes"]) {
      vi.stubEnv("EVOLUTION_AUTO_MERGE", value);
      expect(isAutoMergeEnabled()).toBe(false);
    }
    for (const value of ["true", " TRUE "]) {
      vi.stubEnv("EVOLUTION_AUTO_MERGE", value);
      expect(isAutoMergeEnabled()).toBe(true);
    }
  });

  it("tells the agent when PRs wait for a human", () => {
    expect(buildEvolutionInstructions(false)).toContain(MANUAL_MERGE_NOTE);
    expect(buildEvolutionInstructions(true)).not.toContain(MANUAL_MERGE_NOTE);
  });
});
