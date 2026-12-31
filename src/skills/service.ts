import fs from "node:fs";
import path from "node:path";
import { SKILLS_DIR } from "../shared/paths.js";
import { filesOf, fingerprintOf } from "./folder.js";
import { parseGitHubAddress } from "./github-address.js";
import { fetchFolder, type Tree } from "./github.js";
import { SkillStore } from "./store.js";
import type {
  Skill,
  SkillSummary,
  SkillMeta,
  SkillFrontmatter,
  SkillInstallGitHub,
  SkillInstallUpload,
  SkillOffer,
  SkillPatch,
  SkillSource,
} from "./types.js";

// ---------------------------------------------------------------------------
// Module-level singleton accessor (for agent.ts to import)
// ---------------------------------------------------------------------------

let _instance: SkillService | null = null;

export function getSkillService(): SkillService | null {
  return _instance;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(...args: unknown[]): void {
  console.log("[skills]", ...args);
}

/**
 * Parse YAML-like frontmatter from a SKILL.md file.
 * No external YAML dependency — only handles simple `key: value` lines.
 */
function parseFrontmatter(content: string): {
  frontmatter: SkillFrontmatter;
  body: string;
} {
  const lines = content.split("\n");

  // Must start with ---
  if (lines[0]?.trim() !== "---") {
    return {
      frontmatter: {} as SkillFrontmatter,
      body: content,
    };
  }

  // Find the closing ---
  let closingIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") {
      closingIndex = i;
      break;
    }
  }

  if (closingIndex === -1) {
    return {
      frontmatter: {} as SkillFrontmatter,
      body: content,
    };
  }

  // Parse key: value lines between the fences
  const frontmatter: Record<string, string> = {};
  for (let i = 1; i < closingIndex; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith("#")) continue;

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;

    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();

    // Strip surrounding quotes
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    frontmatter[key] = value;
  }

  const body = lines.slice(closingIndex + 1).join("\n");

  return { frontmatter: frontmatter as SkillFrontmatter, body };
}

// ---------------------------------------------------------------------------
// Finding the skill in a repository
// ---------------------------------------------------------------------------

/** Where repositories keep their skills: in the root, in folders, or in folders of `skills/`. With several, the address has to say which. */
function skillFolderIn(tree: Tree, start: string): string {
  const has = (folder: string) => tree.file(folder ? `${folder}/SKILL.md` : "SKILL.md") !== undefined;
  if (has(start)) return start;
  const [first, ...others] = [...tree.foldersIn(start), ...tree.foldersIn(start ? `${start}/skills` : "skills")].filter(has);
  if (first === undefined) throw new Error("There is no SKILL.md in it");
  if (others.length > 0) throw new Error(`There are several skills in it: ${[first, ...others].slice(0, 20).join(", ")}. Give the address of one of these folders`);
  return first;
}

/** The bot writes its own, with whether the skill is on and where it is from. */
const isOurs = (file: string): boolean => /^\.meta\.json(\/|$)/i.test(file);

/** Every agent reads it, in every conversation. As much as the format of skills allows. */
const MOST_DESCRIPTION = 1024;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class SkillService {
  private store: SkillStore;
  private skills: Map<string, Skill> = new Map(); // id -> Skill
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.store = new SkillStore();
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async init(): Promise<void> {
    this.store.load();
    this.reloadAll();
    this.startWatcher();
    _instance = this;
    log(`Initialized with ${this.skills.size} skill(s)`);
  }

  stop(): void {
    this.stopWatcher();
    _instance = null;
  }

  // ---------------------------------------------------------------------------
  // CRUD
  // ---------------------------------------------------------------------------

  list(): SkillSummary[] {
    return Array.from(this.skills.values()).map(toSummary);
  }

  get(id: string): Skill | undefined {
    return this.skills.get(id);
  }

  getByName(name: string): Skill | undefined {
    return Array.from(this.skills.values()).find((s) => s.name === name);
  }

  /**
   * Install an uploaded SKILL.md. Of a skill that is already there it replaces
   * that one file: an upload cannot bring the others back, and whoever switched
   * the skill off did not ask for it to be on again. A bundled skill is not
   * changed: the upload is installed next to it and used instead.
   */
  async installFromUpload(opts: SkillInstallUpload): Promise<Skill> {
    if (!opts.content.trim()) throw new Error("The file is empty");
    const { frontmatter } = parseFrontmatter(opts.content);
    const name = SkillStore.sanitizeName(
      opts.name || frontmatter.name || "unnamed-skill",
    );
    if (!SkillStore.validateName(name))
      throw new Error(`Invalid skill name: ${name}`);
    const found = this.getByName(name);
    const isBundled = found?.source.type === "bundled";
    const existing = isBundled ? undefined : found;
    // The list does not notice a folder that was moved away by hand.
    if (existing && !this.store.skillDirExists(name)) this.remove(existing.id);
    const updated = existing && this.getByName(name) && (await this.update(existing.id, { content: opts.content }));
    if (updated) return updated;

    const source: SkillSource = { type: "upload" };
    const meta = this.store.addSkill(name, opts.content, source);
    if (isBundled && !found.enabled) this.store.updateSkillMeta(meta.id, { enabled: false });
    return this.added(meta, opts.content);
  }

  /**
   * Fetch a skill from GitHub for somebody to decide about. Nothing is installed: pass the
   * offer to `accept` or `discard`. `from`: where repositories are, for tests.
   */
  async offerFromGitHub(opts: SkillInstallGitHub, from?: string): Promise<SkillOffer> {
    const address = parseGitHubAddress(opts.url);
    const { dir, folder, commit, committedAt, isOnlyNumber } = await fetchFolder(address, skillFolderIn, isOurs, from);
    try {
      const files = filesOf(dir);
      const { frontmatter } = parseFrontmatter(fs.readFileSync(path.join(dir, "SKILL.md"), "utf-8"));
      const name = SkillStore.sanitizeName(opts.name || frontmatter.name || path.posix.basename(folder) || address.repo);
      if (!SkillStore.validateName(name)) throw new Error(`"${name}" cannot be the name of a skill. Give it another one with \`name\``);
      const description = frontmatter.description ?? "";
      if (description.length > MOST_DESCRIPTION) throw new Error(`Its description has ${description.length} characters. More than ${MOST_DESCRIPTION} are not allowed, because every agent reads it`);
      const replaces = this.inPlaceOf(name);
      return {
        name, commit, committedAt, isOnlyNumber, files, dir, folder, description,
        url: opts.url, owner: address.owner, repo: address.repo,
        fingerprint: fingerprintOf(dir),
        ...(replaces ? { replaces } : {}),
      };
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }

  /** The skill of this name that is there now. Throws when it is something else, which can hold a key. */
  private inPlaceOf(name: string): SkillOffer["replaces"] {
    this.store.load(); // somebody may have put a folder there a moment ago
    this.reloadAll();
    const found = this.store.getMetaByName(name);
    if (this.store.skillDirExists(name) && (!found || found.source.type === "bundled")) throw new Error(`data/skills/${name} is there and is no skill, so nothing takes its place. Give this skill another name with \`name\``);
    return found && { id: found.id, source: found.source };
  }

  /** Install what was offered, and only that. `keptIn`: where the folder of the one before is. */
  accept(offer: SkillOffer): { skill: Skill; keptIn?: string } {
    const { name, dir, url, commit, fingerprint, replaces } = offer;
    try {
      // Any program of this user can change the files meanwhile.
      if (!fs.existsSync(dir) || fingerprintOf(dir) !== fingerprint) throw new Error("The files are not the ones you were shown any more. Ask for it again");
      if (this.inPlaceOf(name)?.id !== replaces?.id) throw new Error("Another skill of this name was installed or removed since you were asked. Ask for it again");
      // Whoever switched it off did not ask for it to be on again.
      const { meta, keptIn } = this.store.installDir(name, dir, { type: "github", url, commit }, this.getByName(name)?.enabled !== false);
      return { skill: this.added(meta, this.store.readSkillContent(name) ?? ""), keptIn };
    } finally {
      this.discard(offer);
    }
  }

  discard({ dir }: SkillOffer): void {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  private added(meta: SkillMeta, content: string): Skill {
    const skill = this.parseSkillFile(meta.name, content, meta);
    const replaced = this.getByName(meta.name);
    if (replaced) this.skills.delete(replaced.id);
    this.skills.set(skill.id, skill);
    return skill;
  }

  async update(id: string, patch: SkillPatch): Promise<Skill | undefined> {
    const existing = this.skills.get(id);
    if (!existing) return undefined;

    if (patch.content !== undefined && existing.source.type === "bundled") {
      const own = await this.installFromUpload({ name: existing.name, content: patch.content });
      return patch.enabled === undefined ? own : this.update(own.id, { enabled: patch.enabled });
    }
    if (patch.content !== undefined) {
      this.store.updateSkillContent(existing.name, patch.content);
    }
    if (patch.enabled !== undefined) {
      this.store.updateSkillMeta(id, { enabled: patch.enabled });
    }

    // Re-parse the skill
    const meta = this.store.getMetaById(id);
    if (!meta) return undefined;
    const content = this.store.readSkillContent(existing.name);
    if (!content) return undefined;

    const skill = this.parseSkillFile(existing.name, content, meta);
    this.skills.set(id, skill);
    return skill;
  }

  /** Throws for a bundled skill, which an update would bring back. */
  remove(id: string): boolean {
    const skill = this.skills.get(id);
    if (skill?.source.type === "bundled") {
      throw new Error(`${skill.name} comes with the bot and cannot be removed, only switched off`);
    }
    const removed = this.store.removeSkill(id);
    if (removed) {
      // A bundled skill of the same name is used again.
      this.store.load();
      this.reloadAll();
    }
    return removed;
  }

  // ---------------------------------------------------------------------------
  // System prompt
  // ---------------------------------------------------------------------------

  /** `only`: of these, and without where they are, which is nothing for strangers. */
  buildSkillsPromptSection(only?: readonly string[]): string {
    const enabled = this.getEnabledSkills().filter(({ name }) => !only || only.includes(name));
    if (enabled.length === 0) return "";

    // SDK pattern: metadata-only listing with on-demand loading via read_skill tool
    const lines = [
      "## Skills",
      "",
      "The following skills are available. Use the `read_skill` tool to load a skill's full instructions when the task matches its description. When a skill file references a relative path (e.g., `./scripts/helper.py`), use `list_skill_files` to discover companion files and `read_skill` with the `file` parameter to read them.",
      "",
      "<available_skills>",
    ];

    for (const skill of enabled) {
      lines.push("  <skill>");
      lines.push(`    <name>${skill.name}</name>`);
      if (skill.description) {
        lines.push(`    <description>${skill.description}</description>`);
      }
      if (!only) lines.push(`    <location>${skill.filePath}</location>`);
      lines.push("  </skill>");
    }

    lines.push("</available_skills>");

    return lines.join("\n");
  }

  getEnabledSkills(): Skill[] {
    return Array.from(this.skills.values()).filter((s) => s.enabled);
  }

  // ---------------------------------------------------------------------------
  // Internal
  // ---------------------------------------------------------------------------

  private parseSkillFile(
    name: string,
    content: string,
    meta: SkillMeta,
  ): Skill {
    const { frontmatter, body } = parseFrontmatter(content);
    const skillDir = this.store.findSkillDir(name);

    return {
      id: meta.id,
      name: meta.name,
      description: frontmatter.description || "",
      enabled: meta.enabled,
      userInvocable: frontmatter["user-invocable"] !== "false",
      disableModelInvocation:
        frontmatter["disable-model-invocation"] === "true",
      dirPath: skillDir,
      filePath: path.join(skillDir, "SKILL.md"),
      body,
      rawContent: content,
      source: meta.source,
      installedAt: meta.installedAt,
      updatedAt: meta.updatedAt,
    };
  }

  private reloadAll(): void {
    this.skills.clear();
    for (const meta of this.store.getMeta()) {
      const content = this.store.readSkillContent(meta.name);
      if (!content) {
        log(`Warning: no SKILL.md found for "${meta.name}", skipping`);
        continue;
      }
      const skill = this.parseSkillFile(meta.name, content, meta);
      this.skills.set(skill.id, skill);
    }
  }

  private startWatcher(): void {
    try {
      this.watcher = fs.watch(
        SKILLS_DIR,
        { recursive: true },
        (_event, filename) => {
          if (!filename?.endsWith(".md")) return;
          if (this.debounceTimer) clearTimeout(this.debounceTimer);
          this.debounceTimer = setTimeout(() => {
            this.store.load();
            this.reloadAll();
            log("Re-loaded skills after file change");
          }, 1500);
        },
      );
    } catch {
      log("Warning: could not start file watcher for skills directory");
    }
  }

  private stopWatcher(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Strip body/rawContent for list responses. */
function toSummary(skill: Skill): SkillSummary {
  const { body, rawContent, ...rest } = skill;
  return rest;
}
