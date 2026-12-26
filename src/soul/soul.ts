import { lstatSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DATA_DIR } from "../shared/paths.js";

const SOUL_FILE = "SOUL.md";
const SOUL_PATH = join(DATA_DIR, SOUL_FILE);

const DEFAULT_SOUL = `# Soul
You are a helpful AI assistant on Discord.
Be concise, friendly, and direct.
Use casual tone appropriate for Discord.
`;

let soulContent = "";
let watcher: FSWatcher | null = null;
/** The file SOUL.md points to when it is a link, and the watcher for it. */
let linkTarget: string | null = null;
let linkWatcher: FSWatcher | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

async function loadSoul(): Promise<void> {
  try {
    soulContent = await readFile(SOUL_PATH, "utf-8");
    console.log("[soul] Loaded SOUL.md");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      console.log("[soul] SOUL.md not found, creating default");
      await mkdir(dirname(SOUL_PATH), { recursive: true });
      await writeFile(SOUL_PATH, DEFAULT_SOUL, "utf-8");
      soulContent = DEFAULT_SOUL;
      console.log("[soul] Created default SOUL.md");
    } else {
      throw err;
    }
  }
}

function scheduleReload(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(async () => {
    try {
      watchLinkTarget(); // the link may point to another file now
      soulContent = await readFile(SOUL_PATH, "utf-8");
      console.log("[soul] Reloaded SOUL.md");
    } catch {
      // File may have been briefly removed during an editor save; ignore.
    }
  }, 500);
}

/**
 * Watch for changes to a file through its folder. A save often replaces the
 * file, and a watch on the file itself would stay with the old one.
 */
function watchFile(path: string): FSWatcher | null {
  // Without a watcher the bot still works; SOUL.md just stops reloading.
  try {
    const created = watch(dirname(path), { recursive: false }, (_event, filename) => {
      if (filename?.toString() === basename(path)) scheduleReload();
    });
    created.on("error", (err) => {
      console.error("[soul] Watcher failed; SOUL.md no longer reloads:", err);
      created.close();
    });
    return created;
  } catch (err) {
    console.error("[soul] Could not watch SOUL.md; it will not reload:", err);
    return null;
  }
}

/** When SOUL.md is a link, its folder does not show changes to the file it points to. Throws while SOUL.md is missing. */
function watchLinkTarget(): void {
  const target = lstatSync(SOUL_PATH).isSymbolicLink() ? realpathSync(SOUL_PATH) : null;
  if (target === linkTarget) return;
  linkWatcher?.close();
  linkWatcher = target ? watchFile(target) : null;
  linkTarget = target;
}

function startWatcher(): void {
  watcher = watchFile(SOUL_PATH);
  try {
    watchLinkTarget();
  } catch {
    // Just removed. The next change to SOUL.md looks at the link again.
  }
}

export async function initSoul(): Promise<void> {
  await loadSoul();
  startWatcher();
}

export function getSoul(): string {
  return soulContent;
}

export async function setSoul(content: string): Promise<void> {
  await writeFile(SOUL_PATH, content, "utf-8");
  soulContent = content;
}

export function stopSoulWatcher(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  linkWatcher?.close();
  linkWatcher = linkTarget = null;
  if (watcher) {
    watcher.close();
    watcher = null;
    console.log("[soul] Watcher stopped");
  }
}
