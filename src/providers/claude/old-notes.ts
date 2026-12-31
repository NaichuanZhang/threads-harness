// Notes an older version let into a conversation.
//
// The CLI saves the notes and rules it showed the model in the transcript, and
// sends them again whenever the conversation is resumed. So one that started
// before the bot left out the notes above the workspace (see notes.ts) still
// holds the private ones of the person hosting it. And one that was copied to
// another channel holds those of the channel it came from. This takes them out of
// the stored conversation. Everything that was said stays.
//
// The transcript format is the CLI's own and not documented. An entry that does
// not look as expected is left as it is; session-isolation.test.ts checks the
// result with the real CLI.

import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isInsideDir } from "../../sdk/session-dirs.js";
import { realFolder, type NotePlaces } from "./notes.js";

/** The entries that hold notes: read at the start, added for a file, and recalled from memory. */
const HOLDS_NOTES = /"type":"(instructions|nested_memory|relevant_memories)"/;

type Note = { path: string };

interface Entry {
  /** The entry as text for the model. Without it, the CLI makes it again. */
  rendered?: unknown;
  attachment?:
    | { type: "instructions"; files: Note[] }
    | { type: "nested_memory"; path: string; content: object }
    | { type: "relevant_memories"; memories: Note[] };
}

type Attachment = NonNullable<Entry["attachment"]>;

/** The same attachment when all its notes are wanted, else a copy with the wanted ones. */
function cleanAttachment(attachment: Attachment, wanted: (file: string) => boolean): Attachment {
  switch (attachment.type) {
    case "instructions": {
      const files = attachment.files.filter((file) => wanted(file.path));
      return files.length === attachment.files.length ? attachment : { ...attachment, files };
    }
    case "relevant_memories": {
      const memories = attachment.memories.filter((memory) => wanted(memory.path));
      return memories.length === attachment.memories.length ? attachment : { ...attachment, memories };
    }
    case "nested_memory":
      return wanted(attachment.path)
        ? attachment
        : { ...attachment, content: { ...attachment.content, content: "", rawContent: "" } };
  }
}

/** One line of a transcript, without the notes that are not `wanted`. */
function cleanLine(line: string, wanted: (file: string) => boolean): string {
  if (!HOLDS_NOTES.test(line)) return line; // most lines, and they can be long
  try {
    const { rendered: _rendered, attachment, ...rest } = JSON.parse(line) as Entry;
    const cleaned = attachment && cleanAttachment(attachment, wanted);
    return !cleaned || cleaned === attachment ? line : JSON.stringify({ ...rest, attachment: cleaned });
  } catch {
    return line; // cut off by a crash, or not in this shape: not ours to repair
  }
}

/** Which notes are for a conversation: those in the workspace and in its own folder, but not another channel's. */
function wantedNotes({ workspace, cwd, leftChannel, foreignNotes = [] }: NotePlaces): (file: string) => boolean {
  const isIn = (folder: string) => {
    const real = realFolder(folder).normalize("NFC");
    return (file: string) => isInsideDir(real, file.normalize("NFC"));
  };
  const [inWorkspace, inCwd, isLeft] = [isIn(workspace), isIn(cwd), leftChannel ? isIn(leftChannel) : () => false];
  const others = foreignNotes.map((folder) => realFolder(folder).normalize("NFC"));
  const isForeign = (file: string) => others.some((folder) => path.dirname(file.normalize("NFC")) === folder || isInsideDir(path.join(folder, ".claude"), file.normalize("NFC")));
  return (file) => inCwd(file) || (inWorkspace(file) && !isLeft(file) && !isForeign(file));
}

/**
 * Take every note that is not for it out of a stored conversation and its
 * subagents'. Only writes when there is one, so once.
 */
export function dropUnwantedNotes(places: NotePlaces, transcriptDir: string, sessionId: string): void {
  const wanted = wantedNotes(places);
  const own = path.join(transcriptDir, sessionId);
  const subagents = existsSync(own) ? readdirSync(own, { recursive: true, encoding: "utf-8" }) : [];
  const transcripts = [`${own}.jsonl`, ...subagents.filter((name) => name.endsWith(".jsonl")).map((name) => path.join(own, name))];
  for (const transcript of transcripts) {
    const before = readFileSync(transcript, "utf-8");
    const after = before.split("\n").map((line) => cleanLine(line, wanted)).join("\n");
    if (after === before) continue;
    // Next to it and then in its place, so a crash cannot leave half a conversation.
    writeFileSync(`${transcript}.tmp`, after, { mode: statSync(transcript).mode });
    renameSync(`${transcript}.tmp`, transcript);
  }
}
