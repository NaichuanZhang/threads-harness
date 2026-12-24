import { describe, it, expect, vi } from "vitest";
import {
  EMBED_DESCRIPTION_LIMIT,
  MAX_SKILL_LIST_PAGES,
  SKILL_DESCRIPTION_MAX,
  buildSkillListPages,
  formatSkillListLine,
  truncateSkillDescription,
  type SkillListEntry,
} from "../../src/bot/skills-list.js";

function makeSkills(count: number, descLength: number): SkillListEntry[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `skill-${i}`,
    description: "x".repeat(descLength),
    enabled: i % 2 === 0,
    source: { type: i % 3 === 0 ? "github" : i % 3 === 1 ? "upload" : "local" },
  }));
}

describe("truncateSkillDescription", () => {
  it("leaves short descriptions untouched", () => {
    expect(truncateSkillDescription("short and sweet")).toBe("short and sweet");
  });

  it("collapses whitespace and newlines", () => {
    expect(truncateSkillDescription("a\n  b\tc")).toBe("a b c");
  });

  it("truncates long descriptions with an ellipsis", () => {
    const out = truncateSkillDescription("y".repeat(500));
    expect(out.length).toBeLessThanOrEqual(SKILL_DESCRIPTION_MAX);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("formatSkillListLine", () => {
  it("includes name, status and source", () => {
    const line = formatSkillListLine({
      name: "mem9",
      description: "cloud memory",
      enabled: true,
      source: { type: "github" },
    });
    expect(line).toBe("**mem9** — cloud memory [On] (GitHub)");
  });

  it("handles a missing description and disabled state", () => {
    const line = formatSkillListLine({
      name: "qr-code",
      enabled: false,
      source: { type: "local" },
    });
    expect(line).toBe("**qr-code** — _no description_ [Off] (Local)");
  });
});

describe("buildSkillListPages", () => {
  it("returns nothing for an empty list", () => {
    expect(buildSkillListPages([])).toEqual([]);
  });

  it("fits the real-world case (20 verbose skills) on a single page", () => {
    const descriptions = buildSkillListPages(makeSkills(20, 900));
    expect(descriptions).toHaveLength(1);
    expect(descriptions[0]!.length).toBeLessThanOrEqual(EMBED_DESCRIPTION_LIMIT);
  });

  it("keeps every page under Discord's limit for 30 verbose skills", () => {
    const descriptions = buildSkillListPages(makeSkills(30, 900));
    expect(descriptions.length).toBeGreaterThan(0);
    for (const description of descriptions) {
      expect(description.length).toBeLessThanOrEqual(EMBED_DESCRIPTION_LIMIT);
    }
  });

  it("stays under the limit and page count for a pathological list", () => {
    const descriptions = buildSkillListPages(makeSkills(5000, 900));
    expect(descriptions.length).toBeLessThanOrEqual(MAX_SKILL_LIST_PAGES);
    for (const description of descriptions) {
      expect(description.length).toBeLessThanOrEqual(EMBED_DESCRIPTION_LIMIT);
    }
    expect(descriptions[descriptions.length - 1]).toContain("more skill(s) not shown");
  });

  it("splits into multiple pages when the budget is exceeded", () => {
    const descriptions = buildSkillListPages(makeSkills(60, 900), 500);
    expect(descriptions.length).toBeGreaterThan(1);
    for (const description of descriptions) {
      expect(description.length).toBeLessThanOrEqual(EMBED_DESCRIPTION_LIMIT);
    }
  });

  it("lists every skill when they all fit", () => {
    const skills = makeSkills(12, 40);
    const descriptions = buildSkillListPages(skills);
    const joined = descriptions.join("\n");
    for (const skill of skills) {
      expect(joined).toContain(`**${skill.name}**`);
    }
  });
});

describe("/skills list", () => {
  /** Run the real command and return the embeds of each message it sent. */
  async function runList(skills: SkillListEntry[]) {
    vi.stubEnv("OPERATOR_USER_ID", "100000000000000001");
    const { handleInteraction, setCommandsSkillService } = await import("../../src/bot/commands.js");
    setCommandsSkillService({ list: () => skills } as never);

    const messages: any[][] = [];
    const calls: string[] = [];
    const send = (kind: string) => async (r: { embeds?: any[]; content?: string; ephemeral?: boolean }) => {
      expect(r.content).toBeUndefined(); // the generic error reply
      expect(r.ephemeral).toBe(true);
      calls.push(kind);
      messages.push(r.embeds!.map((e) => e.toJSON()));
    };
    await handleInteraction({
      commandName: "skills",
      user: { id: "100000000000000001" },
      options: { getSubcommand: () => "list" },
      isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false,
      isModalSubmit: () => false, isChatInputCommand: () => true,
      reply: send("reply"), followUp: send("followUp"),
    } as never);
    return { messages, calls };
  }

  // Discord counts title + description + footer over all embeds of a message.
  const MESSAGE_EMBED_TOTAL = 6000;
  const total = (embeds: any[]) =>
    embeds.reduce((sum, e) => sum + e.title.length + e.description.length + (e.footer?.text.length ?? 0), 0);

  it("keeps each message under Discord's combined embed limit and drops no skill", async () => {
    const skills = makeSkills(44, 900);
    const { messages, calls } = await runList(skills);
    expect(calls).toEqual(["reply", "followUp"]);
    for (const embeds of messages) expect(total(embeds)).toBeLessThanOrEqual(MESSAGE_EMBED_TOTAL);
    const text = messages.flat().map((e) => e.description).join("\n");
    for (const skill of skills) expect(text).toContain(`**${skill.name}**`);
    expect(messages.at(-1)!.at(-1).footer.text).toBe("44 skill(s)");
  });

  it("sends a short list as one message", async () => {
    const { calls } = await runList(makeSkills(5, 40));
    expect(calls).toEqual(["reply"]);
  });
});
