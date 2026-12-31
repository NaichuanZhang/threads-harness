import { watch, existsSync, statSync, readFileSync, type FSWatcher } from "node:fs";
import { readFile, readdir, mkdir } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { contextMemory, type Context } from "../shared/contexts.js";
import { DATA_DIR } from "../shared/paths.js";
import { getDb } from "../db/index.js";
import { chunkText } from "./chunk.js";
import { matchQuery, searchableText } from "./query.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const MEMORY_FILE = join(DATA_DIR, "MEMORY.md");
const MEMORY_DIR = join(DATA_DIR, "memory");
/** One folder for each context, see shared/contexts.ts. */
const CONTEXTS_DIR = join(MEMORY_DIR, "contexts");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MemorySearchResult {
  path: string;
  chunkText: string;
  startLine: number;
  endLine: number;
  score: number;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** mtime (ms) of each indexed file — avoids re-indexing unchanged files. */
const mtimeCache = new Map<string, number>();

const watchers: FSWatcher[] = [];
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

async function entriesOf(dir: string) {
  return existsSync(dir) ? readdir(dir, { withFileTypes: true }) : [];
}

async function discoverMemoryFiles(): Promise<string[]> {
  const contexts = (await entriesOf(CONTEXTS_DIR)).filter((entry) => entry.isDirectory()).map((entry) => join(CONTEXTS_DIR, entry.name));
  const files = await Promise.all(
    [MEMORY_DIR, ...contexts].map(async (dir) => (await entriesOf(dir)).filter((entry) => entry.isFile() && entry.name.endsWith(".md")).map((entry) => join(dir, entry.name))),
  );
  return [...(existsSync(MEMORY_FILE) ? [MEMORY_FILE] : []), ...files.flat()];
}

// ---------------------------------------------------------------------------
// Indexing
// ---------------------------------------------------------------------------

function indexFile(absPath: string, content: string): void {
  const db = getDb();
  const relPath = relative(DATA_DIR, absPath);

  // Remove old chunks for this file
  db.prepare("DELETE FROM memory_index WHERE path = ?").run(relPath);

  const chunks = chunkText(content);
  // The name of a file often says what it is about.
  const name = basename(absPath, ".md");
  const insert = db.prepare(
    "INSERT INTO memory_index (path, chunk_text, start_line, end_line, words) VALUES (?, ?, ?, ?, ?)"
  );

  const insertAll = db.transaction(() => {
    for (const chunk of chunks) {
      insert.run(relPath, chunk.text, chunk.startLine, chunk.endLine, searchableText(`${name}\n${chunk.text}`));
    }
  });

  insertAll();
  console.log(`[memory] Indexed ${relPath} (${chunks.length} chunks)`);
}

/** Brings the index up to date with the files. */
export async function indexAllFiles(): Promise<void> {
  const files = await discoverMemoryFiles();

  for (const absPath of files) {
    const stat = statSync(absPath);
    const mtime = stat.mtimeMs;
    const cached = mtimeCache.get(absPath);

    if (cached !== undefined && cached === mtime) {
      continue; // unchanged
    }

    const content = await readFile(absPath, "utf-8");
    indexFile(absPath, content);
    mtimeCache.set(absPath, mtime);
  }

  // Drop rows for files that are gone, including ones deleted while the bot was
  // down (those were never in mtimeCache, so the table is the list to check).
  const currentPaths = new Set(files.map((f) => relative(DATA_DIR, f)));
  const indexed = getDb().prepare("SELECT DISTINCT path FROM memory_index").all() as { path: string }[];
  for (const { path: relPath } of indexed) {
    if (currentPaths.has(relPath)) continue;
    getDb().prepare("DELETE FROM memory_index WHERE path = ?").run(relPath);
    mtimeCache.delete(resolve(DATA_DIR, relPath));
    console.log(`[memory] Removed index for deleted file: ${relPath}`);
  }
}

// ---------------------------------------------------------------------------
// File watcher
// ---------------------------------------------------------------------------

function startWatcher(): void {
  // The indexer only reads MEMORY.md and memory/*.md, so watch exactly those
  // two directories, non-recursively (one inotify watch each). A recursive
  // watch of DATA_DIR costs one watch per file/dir, and session folders under
  // data/sdk/ can hold very many (node_modules etc.), which exhausts
  // fs.inotify.max_user_watches and crashes the bot at boot (ENOSPC).
  const onChange = (_event: string, filename: string | Buffer | null) => {
    const name = filename?.toString();
    if (!name || !name.endsWith(".md")) return;

    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      try {
        await indexAllFiles();
        console.log("[memory] Re-indexed after file change");
      } catch (err) {
        console.error("[memory] Re-index error:", err);
      }
    }, 1500);
  };

  for (const dir of [DATA_DIR, MEMORY_DIR]) {
    if (!existsSync(dir)) continue;
    try {
      const w = watch(dir, { recursive: false }, onChange);
      // Async errors (e.g. ENOSPC) must never take the bot down: memory
      // still works, it just stops hot-reloading.
      w.on("error", (err) => {
        console.error(`[memory] Watcher for ${relative(DATA_DIR, dir) || "data/"} failed; hot-reload disabled for it:`, err);
        try { w.close(); } catch { /* already closed */ }
      });
      watchers.push(w);
    } catch (err) {
      console.error(`[memory] Could not watch ${dir}; hot-reload disabled for it:`, err);
    }
  }

  console.log(`[memory] Watching MEMORY.md and memory/ for changes (${watchers.length} watcher(s))`);
}

// ---------------------------------------------------------------------------
// Search (BM25 via FTS5)
// ---------------------------------------------------------------------------

/** In a context only its own memory, elsewhere everything. */
export function searchMemory(
  query: string,
  maxResults: number = 5,
  context?: Context,
): MemorySearchResult[] {
  const match = matchQuery(query);
  if (!match) return [];
  const folder = context ? `${contextMemory(context)}/` : "";

  const rows = getDb()
    .prepare(
      `SELECT path, chunk_text, start_line, end_line, rank
       FROM memory_index
       WHERE memory_index MATCH ? AND substr(path, 1, length(?)) = ?
       ORDER BY rank
       LIMIT ?`
    )
    .all(match, folder, folder, maxResults) as Array<{
      path: string;
      chunk_text: string;
      start_line: number;
      end_line: number;
      rank: number;
    }>;

  return rows.map((row) => ({
    path: row.path,
    chunkText: row.chunk_text,
    startLine: row.start_line,
    endLine: row.end_line,
    score: row.rank, // FTS5 rank (lower = better match)
  }));
}

// ---------------------------------------------------------------------------
// Read specific lines
// ---------------------------------------------------------------------------

export function getMemoryLines(
  filePath: string,
  from?: number,
  lines?: number,
  context?: Context,
): string {
  // filePath is relative to data/ — resolve to absolute
  const absPath = resolve(DATA_DIR, filePath);

  // Path traversal protection
  if (!absPath.startsWith(DATA_DIR + "/") && absPath !== DATA_DIR) {
    return "[memory] Invalid path — access denied";
  }

  if (context && !absPath.startsWith(join(DATA_DIR, contextMemory(context)) + "/")) {
    return `[memory] ${filePath} is not in the memory of this context, which is ${contextMemory(context)}/`;
  }

  if (!existsSync(absPath)) {
    return `[memory] File not found: ${filePath}`;
  }

  const content = readFileSync(absPath, "utf-8");
  const allLines = content.split("\n");

  const startIdx = Math.max((from ?? 1) - 1, 0);
  const count = lines ?? 50;
  const selected = allLines.slice(startIdx, startIdx + count);

  return selected.join("\n");
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export async function initMemory(): Promise<void> {
  // Ensure data/memory directory exists
  if (!existsSync(MEMORY_DIR)) {
    await mkdir(MEMORY_DIR, { recursive: true });
  }

  await indexAllFiles();
  startWatcher();
  console.log("[memory] Initialised");
}

export function stopMemoryWatcher(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (watchers.length) {
    for (const w of watchers.splice(0)) {
      try { w.close(); } catch { /* already closed */ }
    }
    console.log("[memory] Watcher stopped");
  }
}
