// ---------------------------------------------------------------------------
// Questions in a terminal. An interface, so tests can answer them.
// ---------------------------------------------------------------------------

import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

export interface Prompts {
  say(text: string): void;
  ask(question: string): Promise<string>;
  /** Like ask, but what is typed or pasted is not shown. */
  secret(question: string): Promise<string>;
  /** Enter means yes, unless `byDefault` is false. */
  confirm(question: string, byDefault?: boolean): Promise<boolean>;
}

type Streams = { input: NodeJS.ReadableStream; output: NodeJS.WritableStream };

export function terminalPrompts(
  onStop: () => void,
  { input, output: screen }: Streams = { input: process.stdin, output: process.stdout },
): Prompts & { close(): void } {
  let hidden = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!hidden) screen.write(chunk, encoding as BufferEncoding);
      done();
    },
  });
  // No history: the up arrow would bring back a pasted token.
  const rl = createInterface({ input, output, terminal: true, historySize: 0 });
  let closing = false;
  rl.on("SIGINT", () => rl.close());
  // Also Ctrl+D. A pending question never settles after this, so leave here.
  rl.on("close", () => {
    if (!closing) onStop();
  });

  const ask = async (question: string) => (await rl.question(`${question} `)).trim();
  return {
    say: (text) => void screen.write(`${text}\n`),
    ask,
    async secret(question) {
      const answer = ask(`${question} (hidden)`);
      hidden = true;
      try {
        return await answer;
      } finally {
        hidden = false;
        screen.write("\n");
      }
    },
    async confirm(question, byDefault = true) {
      for (;;) {
        const answer = (await ask(`${question} ${byDefault ? "[Y/n]" : "[y/N]"}`)).toLowerCase();
        if (answer === "") return byDefault;
        if (["y", "yes"].includes(answer)) return true;
        if (["n", "no"].includes(answer)) return false;
      }
    },
    close() {
      closing = true;
      rl.close();
    },
  };
}
