// What an address on GitHub leads to, and what is fetched from there.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { offerText } from "../../src/bot/skill-offers.js";
import { parseFrontmatter } from "../../src/skills/frontmatter.js";
import { parseGitHubAddress } from "../../src/skills/github-address.js";
import { skillText, useFakeGitHub } from "../helpers/fake-github.js";

const github = useFakeGitHub();

describe("an address", () => {
  it.each([
    ["https://github.com/a/b", "b", []],
    ["https://www.github.com/a/b.git", "b", []],
    ["https://github.com/a_corp/b", "b", [], "a_corp"],
    ["https://github.com/a/.claude/tree/main", ".claude", ["main"]],
    ["https://github.com/a/b/tree/main/skills/hello%20you/", "b", ["main", "skills", "hello you"]],
    ["https://github.com/a/b/tree/refs/heads/main/x", "b", ["main", "x"]],
    ["https://github.com/a/b/blob/v1.2/x/SKILL.md", "b", ["v1.2", "x"]],
    ["https://github.com/a/b/raw/refs/heads/main/SKILL.md", "b", ["main"]],
    ["https://github.com/a/b/commit/0123abc", "b", ["0123abc"]],
    ["https://raw.githubusercontent.com/a/b/refs/heads/main/x/SKILL.md", "b", ["main", "x"]],
  ])("%s", (url, repo, rest, owner = "a") => expect(parseGitHubAddress(url)).toEqual({ owner, repo, rest }));

  it.each([
    "https://example.com/a/b", "http://github.com/a/b", "https://github.com/a", "nonsense", "https://github.com/a/b/issues/1", "https://github.com/--upload-pack=x/b", "https://github.com/a/..%2Fb",
    "https://github.com/a/b/tree/main/%2e%2e/%2e%2e/etc", "https://github.com/a/b/tree/main/..%2F..%2Fetc", "https://github.com/a/b/tree/main/x%5Cy", "https://github.com/a/b/tree/main/100%",
    "https://github.com/a/b/blob/main/README.md", "https://github.com/a/b/blob/SKILL.md", "https://github.com.example.com/a/b",
  ])("not %s", (url) => expect(() => parseGitHubAddress(url)).toThrow(/An address looks like/));

  it.each(["https://github.com/a/b/pull/9", "https://github.com/a/b/tree/refs/pull/9/head/x", "https://github.com/a/b/tree/refs%2Fpull%2F9%2Fhead"])("not of a pull request: %s", (url) =>
    expect(() => parseGitHubAddress(url)).toThrow(/pull request can be from anybody|An address looks like/));
});

describe("the top of a SKILL.md", () => {
  const read = (text: string) => parseFrontmatter(`---\n${text}\n---\nBody`);
  it.each([
    ["description: Short: with a colon", "Short: with a colon"],
    [`description: "In quotes"`, "In quotes"],
    ["description: >\n  Over two\n  lines.\n\n  And more.\nname: x", "Over two lines. And more."],
    ["description: |-\n  One.\n  Two.", "One. Two."],
    ["description: Begins here\n  and goes on.", "Begins here and goes on."],
    ["description:\n  Begins below.", "Begins below."],
    ["description: Mine.\nmetadata:\n  description: Not this one.", "Mine."],
  ])("%j", (text, description) => expect(read(text)).toMatchObject({ frontmatter: { description }, body: "Body" }));
});

describe("what is fetched", () => {
  const at = (rest: string) => ({ url: `https://github.com/somebody/tools/tree/${rest}` });

  it("is one commit, with its files, and nothing is installed yet", async () => {
    const commit = github.put({ "SKILL.md": skillText("hello"), "scripts/run.sh": "echo hi" });
    const found = await github.offer();
    expect(found).toMatchObject({ name: "hello", description: "About hello", commit, folder: "", owner: "somebody", repo: "tools", isOnlyNumber: false });
    expect(found.files.map((file) => file.path)).toEqual(["SKILL.md", "scripts/run.sh"]);
    expect(found.dir).toContain(github.root); // where the helper looks for what is left behind
    expect(github.service.getByName("hello")).toBeUndefined();
    github.service.discard(found);
  });

  it("can be an older one, a folder, or the only skill in a repository of something else", async () => {
    const old = github.put({ "skills/hello/SKILL.md": skillText("hello", "Old.") });
    github.put({ "skills/hello/SKILL.md": skillText("hello", "New."), "src/main.ts": "x" });
    const [first, second] = [await github.offer(at(`${old}/skills/hello`)), await github.offer()];
    expect([first.commit, first.folder, second.folder]).toEqual([old, "skills/hello", "skills/hello"]);
    expect(first.files.map((file) => file.path)).toEqual(["SKILL.md"]);
    expect(github.service.accept(first).skill.rawContent).toContain("Old.");
    github.service.discard(second);
  });

  it("is named by a branch with a slash, or by a tag", async () => {
    const first = github.put({ "skills/hello/SKILL.md": skillText("hello") });
    github.git("tag", "-a", "v1", "-m", "one");
    github.git("switch", "-qc", "feature/skills");
    const second = github.put({ "skills/hello/SKILL.md": skillText("hello", "New.") });
    for (const [rest, commit] of [["feature/skills/skills/hello", second], ["v1", first], ["refs/tags/v1/skills", first], ["HEAD/skills", second]] as const) {
      const found = await github.offer(at(rest));
      expect([found.commit, found.folder, found.isOnlyNumber]).toEqual([commit, "skills/hello", false]);
      github.service.discard(found);
    }
  });

  it("says when a commit is on no branch, as one from somebody's copy", async () => {
    const newest = github.put({ "SKILL.md": skillText("hello") });
    github.git("switch", "-q", "--detach");
    const theirs = github.put({ "SKILL.md": skillText("hello", "Theirs.") });
    github.git("switch", "-q", "main");
    const [safe, unsafe] = [await github.offer(at(newest)), await github.offer(at(theirs))];
    expect([safe.isOnlyNumber, unsafe.isOnlyNumber, unsafe.commit]).toEqual([false, true, theirs]);
    expect(offerText(safe, "you")).not.toContain("from anybody");
    expect(offerText(unsafe, "you")).toContain("This commit can be from anybody");
    [safe, unsafe].forEach((one) => github.service.discard(one));
  });

  it("takes the name of the repository when nothing else has one", async () => {
    github.put({ "SKILL.md": "Say hello." });
    const found = await github.offer();
    expect(found.name).toBe("tools");
    github.service.discard(found);
  });

  it("follows a link to a folder of the repository", async () => {
    mkdirSync(path.join(github.repo, ".claude/skills"), { recursive: true });
    symlinkSync("../../skills/hello", path.join(github.repo, ".claude/skills/hello"));
    symlinkSync("skills", path.join(github.repo, "all"));
    github.put({ "skills/hello/SKILL.md": skillText("hello") });
    for (const rest of ["main/.claude/skills/hello", "main/all/hello"]) {
      const found = await github.offer(at(rest));
      expect(found.folder).toBe("skills/hello");
      expect(github.service.accept(found).skill.name).toBe("hello");
    }
  });

  it("has to be clear about which one", async () => {
    github.put({ "a/SKILL.md": skillText("a"), "b/SKILL.md": skillText("b") });
    await expect(github.offer()).rejects.toThrow(/several skills in it: a, b\. Give the address of the folder of one/);
    github.put(Object.fromEntries(Array.from({ length: 21 }, (_, n) => [`skills/s${n}/SKILL.md`, skillText(`s${n}`)])));
    await expect(github.offer()).rejects.toThrow(/ and 3 more\. Give/);
  });

  it("does nothing that the repository's settings say", async () => {
    const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 9\n";
    const ran = path.join(github.root, "ran-a-filter");
    const settings = { "filter.theirs.smudge": `touch '${ran}'; cat`, "log.showSignature": "true", "safe.bareRepository": "explicit", "init.defaultObjectFormat": "sha256" }; // Git LFS is such a filter
    vi.stubEnv("GIT_CONFIG_COUNT", String(Object.keys(settings).length));
    Object.entries(settings).forEach(([name, value], n) => { vi.stubEnv(`GIT_CONFIG_KEY_${n}`, name); vi.stubEnv(`GIT_CONFIG_VALUE_${n}`, value); });
    const commit = github.put({ "a/SKILL.md": skillText("a"), "b/SKILL.md": skillText("b"), "b/model.bin": pointer, ".gitattributes": "*.md filter=theirs" });
    const found = await github.offer(at("main/a"));
    expect(found.commit).toBe(commit);
    expect(found.files.map((file) => file.path)).toEqual(["SKILL.md"]);
    await expect(github.offer(at("main/b"))).rejects.toThrow(/model\.bin is kept in Git LFS/);
    expect(existsSync(ran)).toBe(false);
    github.service.discard(found);
  });

  it("leaves out the note that the bot keeps about each skill", async () => {
    github.put({ "SKILL.md": skillText("hello"), ".meta.json/x": "a folder", "x/.meta.json": "kept" });
    const found = await github.offer();
    expect(found.files.map((file) => file.path)).toEqual(["SKILL.md", "x/.meta.json"]);
    expect(github.service.accept(found).skill.source.type).toBe("github");
  });

  const link = (to: string, name = "notes.md") => { mkdirSync(path.dirname(path.join(github.repo, name)), { recursive: true }); symlinkSync(to, path.join(github.repo, name)); };
  it.each([
    ["no skill", () => github.put({ "README.md": "x" }), /no SKILL\.md/],
    ["a link out of the folder", () => { link("../../../../etc/hosts"); github.put({ "SKILL.md": skillText("hello") }); }, /notes\.md is a link out of the folder/],
    ["an absolute link", () => { link("/etc/hosts"); github.put({ "SKILL.md": skillText("hello") }); }, /link out of the folder/],
    ["a link to nothing", () => { link("later.md"); github.put({ "SKILL.md": skillText("hello") }); }, /link out of the folder/],
    ["too many files", () => github.put({ "SKILL.md": skillText("hello"), ...Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`f/${i}`, "x"])) }), /More than 500 files/],
    ["a file that is large, though it packs well", () => { writeFileSync(path.join(github.repo, "zeros"), Buffer.alloc(21 * 1024 * 1024)); github.put({ "SKILL.md": skillText("hello") }); }, /Larger than 20 MB/],
    ["a long description", () => github.put({ "SKILL.md": skillText("hello", "x", "y".repeat(1201)) }), /description has 1201 characters/],
    ["another repository in it", () => { github.put({ "SKILL.md": skillText("hello") }); github.git("update-index", "--add", "--cacheinfo", `160000,${github.git("rev-parse", "HEAD")},lib`); github.git("commit", "-qm", "x"); }, /lib is another repository/],
  ])("is refused with %s", async (_what, make, error) => {
    make();
    await expect(github.offer()).rejects.toThrow(error);
  });

  it.each([
    ["main/mine", () => { link("/etc", "mine"); github.put({ "SKILL.md": skillText("hello") }); }, /mine is a link out of the repository/],
    ["main/mine/x", () => { link("../../..", "mine"); github.put({ "SKILL.md": skillText("hello") }); }, /mine is a link out of the repository/],
    ["main/a", () => { link("b", "a"); link("a", "b"); github.put({ "SKILL.md": skillText("hello") }); }, /leads in circles/],
    ["main/SKILL.md", () => github.put({ "SKILL.md": skillText("hello") }), /is a file, not a folder/],
    ["main/gone", () => github.put({ "SKILL.md": skillText("hello") }), /no folder gone in somebody\/tools/],
    ["gone/x", () => github.put({ "SKILL.md": skillText("hello") }), /no branch or tag gone in it$/],
    ["0123abc", () => github.put({ "SKILL.md": skillText("hello") }), /all 40 signs/],
  ])("is not found at %s", async (rest, make, error) => {
    make();
    await expect(github.offer(at(rest))).rejects.toThrow(error);
  });

  it("never lets one file hide another whose name differs in capitals", async () => {
    github.put({ "SKILL.md": skillText("hello") });
    const other = execFileSync("git", ["-C", github.repo, "hash-object", "-w", "--stdin"], { input: skillText("hello", "Other."), encoding: "utf8" }).trim();
    github.git("update-index", "--add", "--cacheinfo", `100644,${other},skill.md`);
    github.git("commit", "-qm", "x");
    const ignoresCase = existsSync(path.join(github.repo, ".GIT"));
    if (ignoresCase) return void (await expect(github.offer()).rejects.toThrow(/same name as another file/));
    const found = await github.offer();
    expect(found.files).toHaveLength(2);
    github.service.discard(found);
  });

  it("never takes a link for a folder whose name differs in capitals", async () => {
    github.put({ "SKILL.md": skillText("hello") });
    const target = github.git("rev-parse", "HEAD:SKILL.md");
    const link = execFileSync("git", ["-C", github.repo, "hash-object", "-w", "--stdin"], { input: "elsewhere", encoding: "utf8" }).trim();
    github.git("update-index", "--add", "--cacheinfo", `120000,${link},Notes`, "--cacheinfo", `120000,${link},notes/a`, "--cacheinfo", `100644,${target},elsewhere/b`);
    github.git("commit", "-qm", "x");
    // On a disk that knows capitals the links lead to nothing, or out of their folder.
    await expect(github.offer()).rejects.toThrow(/same name as another file|link out of the folder/);
  });

  it("cannot be written outside, whatever a name is", async () => {
    github.put({ "SKILL.md": skillText("hello") });
    const file = github.git("rev-parse", "HEAD:SKILL.md");
    const make = (input: string) => execFileSync("git", ["-C", github.repo, "hash-object", "-t", "tree", "-w", "--stdin", "--literally"], { input: Buffer.from(input, "latin1"), encoding: "utf8" }).trim();
    const raw = (id: string) => Buffer.from(id, "hex").toString("latin1");
    const inner = make(`100644 SKILL.md\0${raw(file)}`);
    const outer = make(`40000 ..\0${raw(inner)}100644 SKILL.md\0${raw(file)}`);
    github.git("update-ref", "refs/heads/main", github.git("commit-tree", outer, "-m", "x"));
    await expect(github.offer()).rejects.toThrow(/has the name "\.\.\/SKILL\.md"|Could not get/);
  });

  it("says what is wrong when there is no such repository", async () => {
    await expect(github.offer({ url: "https://github.com/somebody/gone" })).rejects.toThrow(/Could not get somebody\/gone from GitHub: fatal/);
  });
});
