// ---------------------------------------------------------------------------
// Skills management system – type definitions
// ---------------------------------------------------------------------------

import type { FileFound } from "./folder.js";

/** Parsed from YAML frontmatter in SKILL.md files. */
export interface SkillFrontmatter {
  name: string;
  description: string;
  "user-invocable"?: string;
  "disable-model-invocation"?: string;
  [key: string]: string | undefined;
}

/** Discriminated union describing where a skill was installed from. */
export type SkillSource =
  | { type: "upload" }
  /** `commit` is missing on those from before it was kept. `changed`: its text is another one since. */
  | { type: "github"; url: string; commit?: string; changed?: true }
  | { type: "local" }
  /** Comes with the bot, and is read from its checkout. */
  | { type: "bundled" };

/** Full runtime representation of an installed skill. */
export interface Skill {
  /** Unique identifier (nanoid). */
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  userInvocable: boolean;
  disableModelInvocation: boolean;
  /** Absolute path to the skill directory. */
  dirPath: string;
  /** Absolute path to SKILL.md. */
  filePath: string;
  /** Markdown body after frontmatter. */
  body: string;
  /** Full raw file content (frontmatter + body). */
  rawContent: string;
  source: SkillSource;
  /** Epoch milliseconds when the skill was first installed. */
  installedAt: number;
  /** Epoch milliseconds when the skill was last updated. */
  updatedAt: number;
}

/** Lightweight view of a Skill for API list responses (excludes large text fields). */
export type SkillSummary = Omit<Skill, "body" | "rawContent">;

/** Payload for installing a skill from a GitHub repository. */
export interface SkillInstallGitHub {
  url: string;
  name?: string;
}

/** A skill as it is in one commit on GitHub, before somebody decides about it. */
export interface SkillOffer {
  name: string;
  description: string;
  /** What was asked for. */
  url: string;
  owner: string;
  repo: string;
  /** The skill's folder in the repository. Empty: the root. */
  folder: string;
  commit: string;
  committedAt: Date;
  files: FileFound[];
  /** Only its number was given, and no branch or tag is there now: it can be from anybody. */
  isOnlyNumber: boolean;
  /** The skill it would take the place of. */
  replaces?: Pick<SkillMeta, "id" | "source">;
  /** A folder with these files and nothing else, and what they were like when they were fetched. */
  dir: string;
  fingerprint: string;
}

/** Payload for installing a skill via direct content upload. */
export interface SkillInstallUpload {
  content: string;
  name?: string;
}

/** Fields that can be patched on an existing skill. */
export interface SkillPatch {
  enabled?: boolean;
  content?: string;
}

/** Lightweight persistence object for per-skill metadata. */
export interface SkillMeta {
  id: string;
  name: string;
  source: SkillSource;
  enabled: boolean;
  installedAt: number;
  updatedAt: number;
}
