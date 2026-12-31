// A folder in place of https://github.com, with one repository, and a service that installs from it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { SKILLS_DIR } from "../../src/shared/paths.js";
import { SkillService } from "../../src/skills/service.js";
import { REPLACED_SKILLS_DIR } from "../../src/skills/store.js";
import type { SkillInstallGitHub, SkillOffer } from "../../src/skills/types.js";

export const skillText = (name: string, text = "Say hello.", description = `About ${name}`) => `---\nname: ${name}\ndescription: ${description}\n---\n${text}\n`;

export interface FakeGitHub {
  /** The folder with repositories, and the one repository in it: somebody/tools. */
  root: string;
  repo: string;
  service: SkillService;
  git: (...args: string[]) => string;
  /** Writes the files and commits everything. Returns the commit. */
  put: (files: Record<string, string>) => string;
  offer: (more?: Partial<SkillInstallGitHub>) => Promise<SkillOffer>;
}

/** New for each test, with a folder of its own for temporary files, where nothing may be left. */
export function useFakeGitHub(): FakeGitHub {
  const github = {} as FakeGitHub;
  beforeEach(async () => {
    const root = mkdtempSync(path.join(tmpdir(), "th-test-github-"));
    const repo = path.join(root, "somebody/tools.git");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { encoding: "utf8" }).trim();
    const put = (files: Record<string, string>) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
        writeFileSync(path.join(repo, name), text);
      }
      git("add", "-A");
      git("commit", "-qm", "x", "--allow-empty", "--no-verify");
      return git("rev-parse", "HEAD");
    };
    mkdirSync(repo, { recursive: true });
    mkdirSync(path.join(root, "tmp"));
    vi.stubEnv("TMPDIR", path.join(root, "tmp"));
    git("init", "-q", "-b", "main");
    for (const what of ["allowFilter", "allowAnySHA1InWant"]) git("config", `uploadpack.${what}`, "true"); // as GitHub does, else git sends all files at once
    for (const dir of [SKILLS_DIR, REPLACED_SKILLS_DIR]) rmSync(dir, { recursive: true, force: true });
    const service = new SkillService();
    await service.init();
    Object.assign(github, { root, repo, git, put, service, offer: (more = {}) => SkillService.prototype.offerFromGitHub.call(service, { url: "https://github.com/somebody/tools", ...more }, `file://${root}`) } satisfies FakeGitHub);
  });
  afterEach(() => {
    github.service.stop();
    const left = readdirSync(path.join(github.root, "tmp"));
    rmSync(github.root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    expect(left).toEqual([]);
  });
  return github;
}
