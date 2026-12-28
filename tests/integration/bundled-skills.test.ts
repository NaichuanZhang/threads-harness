import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCronJobCreate } from "../../src/cron/validate.js";
import { buildSessionPrompt } from "../../src/sdk/session-prompt.js";
import { BUNDLED_SKILLS_DIR, SKILLS_DIR } from "../../src/shared/paths.js";
import { SkillService } from "../../src/skills/service.js";
import { handleSkillTool } from "../../src/skills/tools.js";

// The skills that come with the bot are read from its checkout and never written there.

const NAME = "discord-component";
const names = readdirSync(BUNDLED_SKILLS_DIR);
const bundledFile = join(BUNDLED_SKILLS_DIR, NAME, "SKILL.md");
const original = readFileSync(bundledFile, "utf8");
const ownFile = join(SKILLS_DIR, NAME, "SKILL.md");
const own = (body: string) => `---\nname: ${NAME}\ndescription: My own\n---\n${body}`;

let service: SkillService;
const start = async () => {
  service?.stop();
  service = new SkillService();
  await service.init();
};
const found = () => service.getByName(NAME)!;
const read = () => JSON.parse(handleSkillTool("read_skill", { skill_name: NAME }));

beforeEach(async () => {
  rmSync(SKILLS_DIR, { recursive: true, force: true });
  await start();
});
afterEach(() => {
  service.stop();
  expect(readFileSync(bundledFile, "utf8")).toBe(original);
  expect(readdirSync(join(BUNDLED_SKILLS_DIR, NAME))).toEqual(["SKILL.md"]);
});

describe("bundled skills", () => {
  it("are there on a new install, listed for the agent and readable", () => {
    expect(service.list().map((skill) => skill.name).sort()).toEqual([...names].sort());
    expect(service.buildSkillsPromptSection()).toContain(bundledFile);
    expect(read().content).toBe(original);
    expect(JSON.parse(handleSkillTool("list_skill_files", { skill_name: NAME })).files).toEqual(["SKILL.md"]);
  });

  it.each(names)("%s says its name and when to use it", (name) => {
    const skill = service.getByName(name)!;
    expect(skill.rawContent).toContain(`\nname: ${name}\n`);
    expect(skill.description.length).toBeGreaterThan(80);
    expect(skill.description.length).toBeLessThan(700);
  });

  it("stay off after a restart, and come on again", async () => {
    await service.update(found().id, { enabled: false });
    await start();
    expect(found().enabled).toBe(false);
    expect(service.buildSkillsPromptSection()).not.toContain(bundledFile);
    expect(read().error).toContain("disabled");
    await service.update(found().id, { enabled: true });
    await start();
    expect(found().enabled).toBe(true);
  });

  it("give way to an installed skill of the same name, and come back when it is removed", async () => {
    await service.installFromUpload({ content: own("Mine") });
    for (const again of [false, true]) {
      if (again) await start();
      expect(service.list().filter((skill) => skill.name === NAME)).toHaveLength(1);
      expect(found()).toMatchObject({ description: "My own", source: { type: "upload" } });
      expect(read().content).toBe(own("Mine"));
    }
    service.remove(found().id);
    expect(existsSync(ownFile)).toBe(false);
    expect(read().content).toBe(original);
  });

  it("give way to a folder that was put there by hand", async () => {
    mkdirSync(join(SKILLS_DIR, NAME), { recursive: true });
    writeFileSync(ownFile, own("By hand"));
    await start();
    expect(read().content).toBe(own("By hand"));
  });

  it("are changed in a copy, which is off when they were", async () => {
    await service.update(found().id, { enabled: false });
    const changed = await service.update(found().id, { content: own("Changed") });
    expect(changed).toMatchObject({ body: "Changed", enabled: false });
    expect(readFileSync(ownFile, "utf8")).toBe(own("Changed"));
    // Switching another one must not switch the replaced one on.
    const other = service.getByName(names.find((name) => name !== NAME)!)!;
    await service.update(other.id, { enabled: false });
    service.remove(found().id);
    expect(found()).toMatchObject({ enabled: false, source: { type: "bundled" } });
  });

  it("cannot be removed", () => {
    expect(() => service.remove(found().id)).toThrow(/cannot be removed/);
    expect(found()).toBeDefined();
  });
});

describe("what the skills and the prompt say", () => {
  it("scheduled-tasks shows a job that the scheduler accepts", () => {
    const text = service.getByName("scheduled-tasks")!.body;
    const job = text.match(/<<'JSON'\n([\s\S]*?)\nJSON/)![1];
    const { payload, delivery } = parseCronJobCreate(JSON.parse(job));
    expect(payload.kind).toBe("agentTurn");
    // Without it the job runs as the operator, whoever asked for it.
    expect(delivery?.mentionUser).toBeTruthy();
    expect(text).toMatch(/`delivery\.mentionUser` \| Always set it.*runs as them.*as the operator/);
  });

  it("scheduled-tasks says what a change replaces, so that a job keeps its model", () => {
    const text = service.getByName("scheduled-tasks")!.body;
    expect(text).toMatch(/`schedule`, `payload` and `delivery`\s+are\s+each\s+replaced\s+as\s+a\s+whole/);
    expect(text).toContain("| `payload.model` |");
  });

  it("discord-component puts the safe button first before something hard to undo", () => {
    const step = found().body.split("\n").find((line) => line.includes("Ask with buttons that name the action"))!;
    expect(step.indexOf("Keep them")).toBeGreaterThan(0);
    expect(step.indexOf("Keep them")).toBeLessThan(step.indexOf("Delete 40 branches"));
  });

  it("every full session is told when to ask, also with all skills off", async () => {
    for (const { id } of service.list()) await service.update(id, { enabled: false });
    const prompt = buildSessionPrompt({ agent: "Claude", channelId: "chan-1", dir: "/tmp/x" });
    expect(prompt).toContain("No answer is not a yes");
    expect(prompt).not.toContain("<available_skills>");
  });
});
