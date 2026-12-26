// memory_search over real files: notes are found by a question as a person or a
// model would ask it, in English and in languages written without spaces.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(path.join(tmpdir(), "harness-memory-"));
vi.stubEnv("DISCORDCLAW_DATA_DIR", dataDir);
vi.resetModules();

const NOTES: Record<string, string> = {
  "blog.md": "# Blog\n\nDecision: we deploy the blog to a small server with rsync.",
  "food.md": "# Food\n\nThe user is allergic to peanuts and likes spicy food.",
  "music.md": "# Music\n\nThe band practices on Mondays. The C++ metronome lives in tools/metronome.",
  "travel.md": "# 旅行\n\n用户计划四月去京都旅行，想住在鸭川附近。",
  "japanese.md": "# メモ\n\n会議は毎週ミーティングルームで行います。",
  "server-room.md": "The key is in the top drawer. Its address is 10.20.30.40.",
};

let search: (query: string, max?: number) => string[];
let memory: typeof import("../../src/memory/memory.js");
let db: typeof import("../../src/db/index.js");

beforeAll(async () => {
  mkdirSync(path.join(dataDir, "memory"));
  for (const [name, text] of Object.entries(NOTES)) writeFileSync(path.join(dataDir, "memory", name), text);
  db = await import("../../src/db/index.js");
  db.initDb();
  memory = await import("../../src/memory/memory.js");
  await memory.initMemory();
  memory.stopMemoryWatcher();
  search = (query, max) => memory.searchMemory(query, max).map((hit) => path.basename(hit.path));
});
afterAll(() => vi.unstubAllEnvs());

describe("a note is the first hit for", () => {
  it.each([
    ["deploy blog", "blog.md"],
    ["where do we deploy the blog?", "blog.md"],
    ["blog deployment decision", "blog.md"],
    ["deploying the blog", "blog.md"],
    ["What is the user allergic to?", "food.md"],
    ["user allergies", "food.md"],
    ["what's the user's favourite food", "food.md"],
    ["does the band practise on monday", "music.md"],
    ["C++", "music.md"],
    ["京都", "travel.md"],
    ["京都旅行", "travel.md"],
    ["用户什么时候去京都？", "travel.md"],
    ["trip to 京都", "travel.md"],
    ["ミーティング", "japanese.md"],
    ["会議はどこ", "japanese.md"],
    ["10.20.30.40", "server-room.md"],
    ["server room", "server-room.md"], // from the name of the file
  ])("%s", (query, file) => {
    expect(search(query)[0]).toBe(file);
  });
});

it("finds nothing when only the small words of a question match", () => {
  expect(search("where is the submarine")).toEqual([]);
  expect(search("memory")).toEqual([]); // the folder they are all in
});

it("still looks for the small words when there is nothing else", () => {
  expect(search("the")).not.toEqual([]);
});

it.each(["", "   ", "?!", "\"", "NEAR(", "a OR", "blog*", "path:blog", "🙂", "-", "(deploy"])("takes any text as a query: %j", (query) => {
  expect(() => search(query)).not.toThrow();
});

it("returns the text as it is in the file, with its lines", () => {
  const [hit] = memory.searchMemory("京都");
  expect(hit).toMatchObject({ path: path.join("memory", "travel.md"), chunkText: NOTES["travel.md"], startLine: 1, endLine: 3 });
});

it("honours the limit", () => {
  expect(search("user 用户 blog band key", 2)).toHaveLength(2);
});

it("the index of an earlier version is replaced, and everything is found again", async () => {
  db.getDb().exec(`
    DROP TABLE memory_index;
    CREATE VIRTUAL TABLE memory_fts USING fts5(path, chunk_text, start_line UNINDEXED, end_line UNINDEXED);
    INSERT INTO memory_fts VALUES ('memory/old.md', 'an old note', 1, 1);
  `);
  vi.resetModules(); // the bot starts again
  const newDb = await import("../../src/db/index.js");
  newDb.initDb();
  const again = await import("../../src/memory/memory.js");
  await again.initMemory();
  again.stopMemoryWatcher();
  expect(path.basename(again.searchMemory("deploying the blog")[0]!.path)).toBe("blog.md");
  expect(newDb.getDb().prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_fts'").get()).toBeUndefined();
});
