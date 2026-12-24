// Messages, one per line. Not node:readline: that also breaks lines at U+2028 and
// U+2029, which JSON allows inside a string, and so tears messages apart.

import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export function onLine(stream: Readable, handle: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  stream.on("data", (chunk: Buffer) => {
    const lines = (rest + decoder.write(chunk)).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) handle(line);
  });
}
