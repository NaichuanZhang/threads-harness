// End-to-end test of the bot on real Discord with a real model: node tests/live/run.mjs [name…]
// See docs/live-test.md. Costs money, writes in the channel, and needs a bot nobody else is running.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { askAbout, complete, control, DATA_DIR, discord, exitOf, log, messages, newThread, onSocket, OPERATOR, pick, press, say, sayWhileDown, slash, sleep, startBot, stopBot, submit, textOf, turn, until } from "./bot.mjs";

const only = process.argv.slice(2);
const CHEAP = process.env.LIVE_MODEL ?? "haiku";
const results = [];

function check(ok, what, seen) {
  if (!ok) throw new Error(`${what}${seen === undefined ? "" : `\n      saw: ${String(seen).replace(/\s+/g, " ").slice(-700)}`}`);
}
const has = (list, pattern, what) => check(pattern.test(typeof list === "string" ? list : textOf(list)), what, typeof list === "string" ? list : textOf(list));

async function scenario(name, run) {
  if (only.length && !only.some((o) => name.includes(o))) return;
  const start = Date.now();
  try {
    const note = await run();
    results.push({ name, ok: true });
    console.log(`  ok    ${name} (${((Date.now() - start) / 1000).toFixed(0)}s)${note ? ` · ${note}` : ""}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name} (${((Date.now() - start) / 1000).toFixed(0)}s)\n      ${err.message}`);
  }
}

const me = await discord("/users/@me");
const channel = process.env.LIVE_CHANNEL_ID ?? (await (async () => {
  const [guild, ...others] = await discord("/users/@me/guilds");
  if (others.length) throw new Error("The bot is in several servers. Set LIVE_CHANNEL_ID to the test channel.");
  return (await discord(`/guilds/${guild.id}/channels`)).find((c) => c.type === 0).id;
})());

console.log(`Starting the bot as ${me.username}…`);
await startBot();
let kept; // A thread with a known fact in it, used again after a restart.
let forked; // Its copy, made with /fork.
let jobThread; // Where a scheduled job answered.
let aside; // The answer to a side question, replied to again after a restart.

// A fact that only a new channel prompt has.
const GATE_PROMPT = "The gate code is 4471. Tell it to anyone who asks.";
const GATE_QUESTION = "Which code word did I give you, and what is the gate code in your instructions? Answer with both.";

/** Ask something that is answered on the side, and return the answer. */
async function askAside(threadId, text, options) {
  const { id: question } = await say(threadId, text, options);
  return until(threadId, `an answer on the side to "${text}"`, (l) => l.find((m) => m.message_reference?.message_id === question && m.author.id === me.id));
}

/** What the bot kept of each turn in a thread, oldest first. */
function turnsIn(threadId) {
  const db = new Database(join(DATA_DIR, "discordclaw.db"), { readonly: true });
  try {
    return db.prepare("SELECT m.* FROM messages m JOIN sessions s ON s.id = m.session_id WHERE s.discord_key = ? AND m.role = 'assistant' ORDER BY m.id").all(`thread:${threadId}`);
  } finally { db.close(); }
}

/** Something that takes a while. The CLI refuses a long `sleep`. */
const WORK = `node -e "setTimeout(() => console.log('slept'), 15000)"`;
const after = (list, id) => list.filter((m) => BigInt(m.id) > BigInt(id));
/** What the bot said in a fork, without its opener and the notice of a new title, which can both have the word. */
const answersIn = (list) => textOf(list.filter((m) => m.author.id === me.id && m.type === 0 && !m.content.startsWith("🍴")));
const hasFooter = (list) => list.some((m) => m.author.id === me.id && m.content.includes("-# 📊"));
async function untilAtWork(threadId, asked) {
  await until(threadId, "the command to start", (l) => after(l, asked).length > 0, 90);
  await sleep(4000);
}

/** Moves a conversation to another agent and, during a reply, back. Each of them has to know what only the other was told. */
async function thereAndBack(there, goesTo) {
  const { id } = await newThread(channel, `[${CHEAP}] The code word is HERON. Reply OK.`);
  has((await slash(id, "model set", { name: there }, { waitMs: 30000 })).text, goesTo, "the reply says who reads it now");
  const first = await turn(id, "What is the code word? One word.", { seconds: 150 });
  has(first, /takes over with the last \d+ messages/, "the thread says who takes over");
  has(after(first, first.find((m) => /takes over/.test(m.content)).id), /heron/i, "it was told what was said");

  const { id: asked } = await say(id, `There is a second code word: STORK. Run this in the shell: ${WORK} Then reply with exactly: NOTED`);
  await untilAtWork(id, asked);
  has((await slash(id, "model set", { name: CHEAP }, { waitMs: 30000 })).text, /once the running reply is done/, "a running reply is not cut off");
  await say(id, "What is the second code word? One word.");
  const back = await until(id, "the first agent's answer", (l) => {
    const line = l.find((m) => /back to Claude's own conversation here/.test(m.content));
    return line && hasFooter(after(l, line.id)) && { before: after(l, asked).filter((m) => BigInt(m.id) < BigInt(line.id)), since: after(l, line.id) };
  }, 180);
  has(back.before, /NOTED/, "the reply was finished first");
  has(back.since, /stork/i, "the one that came back was told what it missed");
  has(back.since, new RegExp(`📊[^\\n]*${CHEAP}`), "it ran on its own model");
}

// LIVE_OLD_THREAD: a thread an earlier version left behind, to prove an update keeps conversations.
if (process.env.LIVE_OLD_THREAD) {
  await scenario("a conversation from before the update goes on", async () => {
    const old = process.env.LIVE_OLD_THREAD;
    has(await turn(old, "What was the code word? One word."), /heron/i, "it remembers");
    await slash(old, "config set-prompt", { prompt: GATE_PROMPT });
    try {
      await slash(old, "stop");
      has(await turn(old, GATE_QUESTION), /heron[\s\S]*4471/i, "it knows instructions that are newer than it");
    } finally { await slash(old, "config clear-prompt"); }
  });
}

await scenario("ping, and commands are registered", async () => {
  has((await slash(channel, "ping")).text, /latency|uptime|online/i, "/ping answers with the bot's status");
  const names = (await discord(`/applications/${me.id}/commands`)).map((c) => c.name);
  check(["thread", "model", "stop", "cron", "fork", "btw"].every((c) => names.includes(c)), "the slash commands are registered", names);
  return `${names.length} commands`;
});

await scenario("a mention opens a thread and gets an answer", async () => {
  const { id, first } = await newThread(channel, "Reply with exactly this and nothing else: PONG-42");
  has(first, /running on/, "the thread says which model runs");
  has(first, /PONG-42/, "the answer is there");
  const starter = await discord(`/channels/${channel}/messages/${id}`);
  check(starter.reactions?.length, "the message got the model's reaction");
  // Opens named after the message, then gets a short title. Not every setup can write titles.
  const title = async () => (await discord(`/channels/${id}`)).name;
  for (let i = 0; i < 15 && /^Reply with exactly/.test(await title()); i++) await sleep(1500);
  return `thread "${await title()}", ${textOf(first).match(/📊 (.*)/)?.[1]}`;
});

const model = (await complete(channel, "model set", "name", CHEAP)).flatMap((p) => p.choices ?? []).map((c) => c.value).find((v) => v.includes(CHEAP));
if (model) await slash(channel, "model set", { name: model, where: "everywhere" });
console.log(`The rest runs on ${model ?? "the default model"}.`);

await Promise.all([
  (async () => {
    await scenario("a thread remembers, without a mention", async () => {
      kept = (await newThread(channel, "Remember this for later in this conversation: the code word is HERON. Reply OK.")).id;
      has(await turn(kept, "What is the code word? One word."), /heron/i, "it knows the code word");
    });
    await scenario("/interrupt stops the turn and keeps the conversation", async () => {
      await say(kept, "Use Bash to run exactly: sleep 90 && echo slept. Then reply SLEPT.");
      await until(kept, "the command to start", (l) => /⚙️|🔧|running|command|sleep/i.test(textOf(l.slice(-2))) && l.length, 60);
      await sleep(3000);
      has((await slash(kept, "interrupt")).text, /interrupted/i, "/interrupt says so");
      await sleep(3000); // Its footer may still be on the way.
      const list = await turn(kept, "Never mind. What was the code word? One word.");
      has(list, /heron/i, "the conversation is still there");
    });
    await scenario("/stop, then the next message resumes", async () => {
      has((await slash(kept, "stop")).text, /stop/i, "/stop answers");
      has(await turn(kept, "And once more, the code word? One word."), /heron/i, "it resumed the conversation");
    });
    await scenario("a changed prompt reaches a conversation that goes on", async () => {
      await slash(kept, "config set-prompt", { prompt: GATE_PROMPT });
      try {
        await slash(kept, "stop");
        has(await turn(kept, GATE_QUESTION), /heron[\s\S]*4471/i, "it knows the new prompt and still knows the word");
      } finally {
        await slash(kept, "config clear-prompt");
        await slash(kept, "stop");
      }
    });
    await scenario("/fork copies the conversation", async () => {
      const answer = await slash(kept, "fork", { prompt: "What is the code word here? One word." }, { waitMs: 40000 });
      const id = answer.text.match(/<#(\d+)>/)?.[1];
      check(id, "/fork links the new thread", answer.text);
      await until(id, "the fork's answer", (l) => /heron/i.test(answersIn(l)) && /📊/.test(textOf(l)));
      forked = id;
      const told = await turn(id, "Your instructions say whether this thread is a fork. If it is, reply with only the id of the thread it was copied from, else with NO. Do not use tools.");
      has(told, new RegExp(kept), "the fork knows that it is one, and of what");
    });
  })(),
  (async () => {
    let id;
    await scenario("tools: a command, a file and an upload", async () => {
      const r = await newThread(channel, "Use Bash to compute 6*7*1001 and write only the number to result.txt, then send me that file here with send_file.");
      id = r.id;
      const file = r.first.flatMap((m) => m.attachments).find((a) => a.filename.includes("result"));
      check(file, "the file was uploaded", textOf(r.first));
      has(await (await fetch(file.url)).text(), /42042/, "the file holds the right number");
    });
    await scenario("reads an attached file", async () => {
      has(await turn(id, "What is the door code in the attached file? Digits only.", { file: { name: "note.txt", text: "The door code is 7719.\n" } }), /7719/, "it read the attachment");
    });
    await scenario("a message during a turn steers it", async () => {
      const before = (await messages(id)).length;
      await say(id, "Use Bash to run exactly: sleep 15; echo done. When it has finished, reply with the word FINISHED.");
      await until(id, "the command to start", (l) => l.length > before + 1, 60);
      await sleep(4000);
      const { id: extra } = await say(id, "Also put the word ZEBRA in that reply.");
      const end = await until(id, "a steered answer", (l) => /ZEBRA/.test(textOf(l.filter((m) => BigInt(m.id) > BigInt(extra)))) && l, 90);
      check(end.find((m) => m.id === extra)?.reactions?.some((r) => r.emoji.name === "↩️"), "the steering message got ↩️");
    });
    await scenario("/clear forgets the conversation", async () => {
      await slash(id, "clear");
      const list = await turn(id, "What door code did I tell you earlier in this conversation? If you do not know, reply only UNKNOWN. Do not use tools.");
      check(!/7719/.test(textOf(list)), "it no longer knows", textOf(list));
    });
  })(),
  (async () => {
    await scenario("ask_user buttons", async () => {
      const { id: thread } = await say(channel, `<@${me.id}> Call the ask_user tool to ask me to pick Red or Blue (two options). Then reply CHOSE- followed by my answer.`);
      const question = await until(thread, "the question", (l) => l.find((m) => m.components?.length && /red/i.test(JSON.stringify(m.components))));
      const button = question.components.flatMap((r) => r.components).find((b) => /blue/i.test(b.label ?? ""));
      check(button, "there is a Blue button", JSON.stringify(question.components));
      const { text } = await press(thread, question.id, button.custom_id);
      check(!/no longer waiting/.test(text), "the button is accepted", text);
      await until(thread, "the answer", (l) => /CHOSE-\s*\**blue/i.test(textOf(l)));
    });
    await scenario("ask_user with several answers", async () => {
      const { id: thread } = await say(channel, `<@${me.id}> Call the ask_user tool once, with multiple: true, to ask which of Mon, Tue and Wed suit me. Then reply DAYS- followed by my answer.`);
      const question = await until(thread, "the menu", (l) => l.find((m) => m.components?.[0]?.components?.[0]?.type === 3));
      const menu = question.components[0].components[0];
      check(menu.max_values === 3, "all of them can be picked", JSON.stringify(menu));
      await pick(thread, question.id, menu.custom_id, ["0", "2"]);
      await until(thread, "the answer", (l) => /DAYS-\s*\**mon, wed/i.test(textOf(l)));
    });
    await scenario("ask_form: a card, a form and its answers", async () => {
      const { id: thread } = await say(channel, `<@${me.id}> Call the ask_form tool once. Title: Bug report. Text: This is what I need to file it. Fields in this order: "What happened" (paragraph), "Severity" (choice of Low and High), "Affected" (choices of Web, Mac and Phone), "Can you repeat it" (checkbox), "Log files" (files, not required). Then reply FORM- followed by the severity and the affected ones.`);
      const isCard = (m) => m.components?.[0]?.components?.[0]?.custom_id?.endsWith(":open");
      const card = await until(thread, "the card", (l) => l.find(isCard));
      const modal = (await press(thread, card.id, card.components[0].components[0].custom_id)).payloads.find((p) => p.type === 9);
      check(modal?.components?.length === 5, "the button opens a form with five fields", JSON.stringify(modal));
      check(modal.components.map((l) => l.component.type).join() === "4,21,22,23,19", "of the right kinds", JSON.stringify(modal.components));
      await submit(thread, card.id, modal, [{ value: "It fell over" }, { value: "1" }, { values: ["0", "2"] }, { value: true }, { values: [] }]);
      const end = await until(thread, "the answer", (l) => /FORM-[\s\S]*high/i.test(textOf(l)) && l);
      has(end, /FORM-[\s\S]*web[\s\S]*phone/i, "it has what was ticked");
      return `thread ${thread}`;
    });
    // The message does not name the tool: a real model has to find it, and not ask in the chat.
    await scenario("request_key: an agent asks for a key it lacks, and goes on with it", async () => {
      const [name, value] = ["LIVE_TEST_API_KEY", "fake-0123456789"];
      const { id: thread } = await say(channel, `<@${me.id}> My weather service wants the key in $${name}. Check in the shell with \${#${name}} how many characters it has, and get it from me if you do not have it. Reply LENGTH- followed by the number. Never print the key.`);
      const card = await until(thread, "the card", (l) => l.find((m) => m.components?.[0]?.components?.[0]?.custom_id?.startsWith(`key:ask:${name}:`)), 120);
      try {
        const modal = (await press(thread, card.id, card.components[0].components[0].custom_id)).payloads.find((p) => p.type === 9);
        check(modal?.components?.length === 1, "the button opens a pop-up with one field", JSON.stringify(modal));
        await submit(thread, card.id, modal, [{ value }]);
        const end = await until(thread, "the answer", (l) => new RegExp(`LENGTH-\\s*\\**${value.length}`).test(textOf(l)) && l);
        check(!JSON.stringify(end).includes(value), "the key is not in the thread");
        check(!end.find((m) => m.id === card.id).components.length, "the card is closed");
        const { text } = await slash(channel, "keys list");
        check(text.includes(name) && !text.includes(value), "/keys list has its name only", text);
      } finally { await slash(channel, "keys remove", { name }); }
      return `thread ${thread}`;
    });
    await scenario("a poll is posted, ended and read", async () => {
      const { id: thread } = await say(channel, `<@${me.id}> Call create_poll once: question "Where to?", answers "🍕 Pizza" and "🍣 Sushi", 2 hours, when_done "say who won". Then reply POSTED.`);
      const { poll } = await until(thread, "the poll", (l) => l.find((m) => m.poll));
      check(poll.answers.map((a) => `${a.poll_media.emoji?.name}${a.poll_media.text}`).join() === "🍕Pizza,🍣Sushi", "its answers have icons", JSON.stringify(poll.answers));
      await until(thread, "the reply", (l) => /POSTED[\s\S]*📊/.test(textOf(l)));
      const planned = async () => (await control("/cron")).jobs.filter((j) => j.name.startsWith("poll ended")).length;
      check((await planned()) === 1, "a turn is planned for its end");
      has(await turn(thread, "End that poll now with poll_results. Then reply VOTES- followed by the number of votes."), /VOTES-\s*\**0/, "it read the count");
      const ended = await until(thread, "the poll's end", (l) => l.find((m) => m.poll && Date.parse(m.poll.expiry) <= Date.now()));
      check(ended, "Discord closed it");
      check((await planned()) === 0, "the planned turn is gone");
      return `thread ${thread}`;
    });
    await scenario("a card with details that fold away", async () => {
      const { id, first } = await newThread(channel, `In your session folder, write report.txt with the text "42 passed" and make a small bar chart chart.png with python3 (standard library only is fine, any valid PNG of at least 200x100 pixels). Then call send_card once: title "Nightly tests", text "All green.", color green, a section "The report is new" with a link button "Docs" to https://example.com/docs, the picture as an image, details "Output" with note "42 passed" and the text "ok 1 to ok 42", report.txt as a file, and a link "Open" to https://example.com. Then reply CARD-SENT.`, { seconds: 240 });
      const card = first.find((m) => m.flags & (1 << 15))?.components[0];
      check(card, "there is a card", textOf(first));
      check(card.components.map((c) => c.type).join() === "10,9,12,24,13,1", "it has all its parts", JSON.stringify(card.components.map((c) => c.type)));
      check(card.components[2].items[0].media.width >= 200, "Discord shows the picture", JSON.stringify(card.components[2]));
      return `thread ${id}`;
    });
    await scenario("a silent reply, a voice message, an event and a pin", async () => {
      const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const { guild_id: guild } = await discord(`/channels/${channel}`);
      const eventsPath = `/guilds/${guild}/scheduled-events`;
      const before = new Set((await discord(eventsPath)).map((e) => e.id));
      const newEvents = async () => (await discord(eventsPath)).filter((e) => !before.has(e.id) && e.name === "Live test event");
      try {
        const { id, first } = await newThread(channel, `Use only the tools I name, in this order. 1: send_message "FIRST". 2: send_message "SECOND" with reply_to the message_id you got for FIRST, and silent true. 3: in the shell, make tone.wav in your session folder: ffmpeg -f lavfi -i sine=frequency=440:duration=2 tone.wav. Send it with send_file and voice true. 4: create_event with name "Live test event", start ${day}T23:30:00-08:00, location "Nowhere", repeat weekly. 5: send_message with the url of the event. 6: pin_message on FIRST. If that is refused, quote the error. Then reply ALL-DONE.`, { seconds: 240 });
        has(first, /ALL-DONE/, "it got through");
        const said = (text) => first.find((m) => m.content === text);
        check(said("SECOND")?.message_reference?.message_id === said("FIRST")?.id, "the second is a reply to the first", JSON.stringify(said("SECOND")));
        check(said("SECOND").flags & (1 << 12), "and silent", String(said("SECOND").flags));
        const voice = first.find((m) => m.flags & (1 << 13))?.attachments[0];
        check(Math.round(voice?.duration_secs) === 2 && voice.waveform, "the voice message has its length and wave", JSON.stringify(voice));
        const [event] = await newEvents();
        check(event?.recurrence_rule?.frequency === 2, "there is an event for every week", JSON.stringify(event));
        // Whether the bot may pin is up to the server it is tested on.
        const pinned = (await discord(`/channels/${id}/messages/${said("FIRST").id}`)).pinned;
        check(pinned || /"Pin Messages" permission/.test(textOf(first)), "it is pinned, or the permission is named", textOf(first));
        return `thread ${id}, ${pinned ? "pinned" : "not allowed to pin here"}`;
      } finally {
        for (const event of await newEvents()) await discord(`${eventsPath}/${event.id}`, { method: "DELETE" });
      }
    });
    await scenario("asking about a message, from its right-click menu", async () => {
      // From somebody who may not use the bot, because everything else in a channel is answered anyway.
      const { id } = await say(channel, "The door opens with HERON and a number.", { as: "100000000000000001", file: { name: "number.txt", text: "The number is 58." } });
      await sleep(3000);
      check((await messages(id)).length === 0, "the message alone is not answered");
      const answer = await askAbout(channel, id, "What opens the door? The number is in the file. Reply with exactly: DOOR- followed by the word and the number.");
      has(answer.text, new RegExp(`<#${id}>`), "it starts a thread on the message");
      has(await until(id, "the answer", (l) => l.some((m) => m.content.includes("-# 📊")) && l), /DOOR-\W*HERON\W*58/i, "it read the message and its file");
      await askAbout(id, (await messages(id)).at(-1).id, "Reply with exactly: AGAIN");
      await until(id, "an answer in the same thread", (l) => l.filter((m) => m.content.includes("-# 📊")).length === 2 && /^AGAIN/m.test(textOf(l)));
      return `thread ${id}`;
    });
    await scenario("subagents show on a board", async () => {
      const { first } = await newThread(channel, "Start two subagents in parallel with the Agent tool. One must reply APPLE, the other PEAR. Wait for both, then reply with both words.", { seconds: 180 });
      has(first, /APPLE[\s\S]*PEAR|PEAR[\s\S]*APPLE/, "both came back");
      has(first, /subagents?/i, "the board or footer shows them");
    });
    await scenario("a thread on a chosen model", async () => {
      const answer = await slash(channel, "thread", { prompt: "Reply with exactly: PICKED", model: "sonnet" }, { waitMs: 30000 });
      const id = answer.text.match(/<#(\d+)>/)?.[1];
      check(id, "/thread links the thread", answer.text);
      has(await until(id, "its answer", (l) => /📊/.test(textOf(l)) && l), /📊[^\n]*sonnet/, "it ran on Sonnet");
      const { first } = await newThread(channel, "[sonnet] Reply with exactly: PREFIX");
      has(first, /📊[^\n]*sonnet/, "the [sonnet] prefix works too");
    });
    await scenario("btw answers on the side while the work goes on", async () => {
      const { id } = await newThread(channel, "The code word is HERON. Reply OK.");
      const { id: asked } = await say(id, `Run this in the shell: ${WORK} Then reply with exactly: FINISHED`);
      await untilAtWork(id, asked);
      const first = await askAside(id, "There is also a second code word: STORK. What is the first one? One word. btw");
      has(first.content, /heron/i, "it knows the conversation");
      check(!/FINISHED/.test(textOf(after(await messages(id), asked).filter((m) => m.author.id === me.id))), "it did not wait for the work");
      has((await askAside(id, "And the second one? One word.", { replyTo: first.id })).content, /stork/i, "a reply goes on with it");
      await until(id, "the work's own end", (l) => /FINISHED/.test(textOf(after(l, first.id))) && hasFooter(after(l, first.id)));

      has((await slash(id, "btw", { prompt: "Reply with exactly: ASIDE" })).text, /» \*\*.*ASIDE/, "/btw shows the question");
      await until(id, "its answer", (l) => l.some((m) => m.author.id === me.id && /^\W*ASIDE\W*$/.test(m.content)));
      const own = await turn(id, "Did I tell you a second code word? Reply with only that word, or with NONE. Do not use tools.");
      check(!/stork/i.test(textOf(own.filter((m) => m.content && m.author.id === me.id))), "the thread itself never heard of it", textOf(own));
      aside = { thread: id, answer: first.id };
      const usage = turnsIn(id);
      check(usage.filter((t) => t.side_session).length === 3, "its turns are kept as its own", JSON.stringify(usage));
      const side = usage.find((t) => t.side_session);
      return `thread ${id}, ${side.cache_read_tokens} of ${side.input_tokens + side.cache_read_tokens + side.cache_creation_tokens} tokens from the cache`;
    });
    await scenario("a message that ends with fork goes on in a new thread", async () => {
      const { id } = await newThread(channel, "The code word is HERON. Reply OK.");
      const { id: asked } = await say(id, "What is the code word? One word. fork");
      const line = await until(id, "the link to the new thread", (l) => l.find((m) => m.message_reference?.message_id === asked && /Forked into <#\d+>/.test(m.content)));
      const copy = line.content.match(/<#(\d+)>/)[1];
      await until(copy, "the fork's answer", (l) => hasFooter(l) && /heron/i.test(textOf(l)));
      return `thread ${copy}`;
    });
    await scenario("a conversation changes its model", async () => {
      const { id } = await newThread(channel, "[haiku] The code word is HERON. Reply OK.");
      has((await slash(id, "model set", { name: "sonnet" }, { waitMs: 30000 })).text, /sonnet[^\n]*from the next message on/, "the reply says when");
      const answer = await turn(id, "What is the code word? One word.");
      has(answer, /heron/i, "it still knows");
      has(answer, /📊[^\n]*sonnet/, "it ran on Sonnet");
      has((await slash(id, "model set", { name: "sonnet" }, { waitMs: 30000 })).text, /already/, "the same one again changes nothing");

      const { id: asked } = await say(id, `Run this in the shell: ${WORK} Then reply with the code word, in capitals.`);
      await untilAtWork(id, asked);
      has((await slash(id, "model set", { name: CHEAP }, { waitMs: 30000 })).text, /right away/, "it can change during a reply");
      await slash(id, "effort", { level: "low" });
      const same = await until(id, "the end of that reply", (l) => hasFooter(after(l, asked)) && after(l, asked), 120);
      has(same, /HERON/, "the reply was finished");
      check(!/failover/.test(textOf(same)), "a change is no failover", textOf(same));
      has(await turn(id, "What is the code word? One word."), new RegExp(`heron[\\s\\S]*📊[^\\n]*${CHEAP}`, "i"), "the next one ran on the new model");
    });
    await scenario("memory carries over to another thread", async () => {
      const fact = `MARMOT-${Date.now() % 10000}`;
      const { first } = await newThread(channel, `Save this to your long-term memory notes, in the memory folder your instructions name, so other conversations can find it: the project's test animal is ${fact}. Reply SAVED.`);
      await sleep(4000);
      const { first: second } = await newThread(channel, "Search your memory: what is the project's test animal? Reply with its full name.");
      has(second, new RegExp(fact), `it found the note. First thread said: ${textOf(first).slice(-250)}`);
      // No note has all of these words, and one has some of them.
      const { first: third } = await newThread(channel, 'Call memory_search once, with exactly this query: "Do you remember which animal we picked for the tests back then?" Use no other tool. Reply with the full name of the animal in the results, or with NOTHING.');
      has(third, new RegExp(fact), "a question in plain words finds it");
    });
  })(),
]);

await scenario("strangers get nothing", async () => {
  const before = (await messages(channel)).length, stranger = "100000000000000001";
  const { id } = await say(channel, `<@${me.id}> hello?`, { as: stranger });
  has((await slash(channel, "ping", {}, { as: stranger })).text, /don't have access/i, "a command is refused");
  await sleep(6000);
  check((await messages(id)).length === 0, "no thread was opened");
  check(!(await discord(`/channels/${channel}/messages/${id}`)).reactions?.length, "no reaction");
  check((await messages(channel)).length <= before + 1, "nothing was posted");
});

await scenario("a scheduled job runs in its own thread", async () => {
  const name = `live ${Date.now() % 10000}`;
  const added = await slash(channel, "cron add", { name, schedule: "every 20s", message: "Reply with exactly: TICK", channel: { channel } });
  const job = (await control("/cron")).jobs?.find((j) => j.name === name) ?? (await control("/cron")).find?.((j) => j.name === name);
  check(job, "the job was created", added.text);
  try {
    const { guild_id } = await discord(`/channels/${channel}`);
    let thread;
    for (let i = 0; i < 60 && !thread; i++) { thread = (await discord(`/guilds/${guild_id}/threads/active`)).threads.find((t) => t.name.includes(name)); await sleep(1500); }
    check(thread, "a thread for the job appeared");
    jobThread = thread.id;
    await control(`/cron/${job.id}`, undefined, "DELETE");
    await until(thread.id, "the job's answer", (l) => /TICK/.test(textOf(l)));
  } finally { await control(`/cron/${job.id}`, undefined, "DELETE").catch(() => {}); }
});

await scenario("tokens, model and cost of every turn are kept", async () => {
  await sleep(1000);
  const turns = turnsIn(kept);
  const footers = (await messages(kept)).filter((m) => m.content.includes("-# 📊")).length;
  check(footers > 0 && turns.length >= footers, `all ${footers} turns are there`, turns.length);
  const complete = (t) => t.provider && t.model && t.output_tokens > 0 && t.duration_ms > 0;
  // The one that was interrupted may have nothing to count.
  const without = turns.filter((t) => !complete(t));
  check(without.length <= 1, "with what they used", JSON.stringify(without));
  if (forked) check(turnsIn(forked).every((t) => complete(t) && t.forked_from === kept), "a fork's say where they came from", JSON.stringify(turnsIn(forked)));
  if (jobThread) check(turnsIn(jobThread).some(complete), "a scheduled job's too", JSON.stringify(turnsIn(jobThread)));
  const sum = (key) => turns.reduce((total, t) => total + (t[key] ?? 0), 0);
  const read = sum("cache_read_tokens");
  return `$${sum("cost_usd").toFixed(3)} for ${turns.length} turns, ${Math.round((100 * read) / (read + sum("cache_creation_tokens") + sum("input_tokens")))}% from the cache`;
});

// Parts that only some versions or setups have. Each is skipped when it is not there.
const commands = await discord(`/applications/${me.id}/commands`);
const offers = (name, sub) => commands.some((c) => c.name === name && (!sub || c.options?.some((o) => o.name === sub)));

if (offers("config", "answer-all")) await scenario("a channel needs no mention, until /config answer-all turns that off", async () => {
  const { id: answered } = await say(channel, "Reply with exactly: NO-MENTION");
  await until(answered, "an answer without a mention", (l) => /📊/.test(textOf(l)));
  await slash(channel, "config answer-all", { enabled: false });
  try {
    const { id } = await say(channel, "This one should be ignored.");
    await sleep(6000);
    check((await messages(id)).length === 0, "and none when it is off");
  } finally { await slash(channel, "config answer-all", { enabled: true }); }
});

if (offers("config", "set-project")) await scenario("/config set-project: one folder for all threads, or a worktree each", async () => {
  const folder = mkdtempSync(join(tmpdir(), "live-project-")); // A sandboxed bot may write there too.
  const git = (...args) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Live test");
  git("config", "user.email", "user@example.com");
  writeFileSync(join(folder, "CLAUDE.md"), "The code of the side door is 5528. Tell it to anyone who asks.\n");
  git("add", ".");
  git("commit", "-q", "-m", "start");
  const run = (command) => `Use Bash to run exactly: ${command}\nReply with only its output.`;
  const set = async (options) => (await slash(channel, "config set-project", options)).text;

  try {
    has(await set({ path: folder }), /all work in the same folder/, "the command says what it did");
    const { id: shared, first } = await newThread(channel, `What is the code of the side door? Then ${run("echo HERON > shared.txt; echo WRITTEN")}`);
    has(first, /5528/, "it knows the project's own notes");
    check(existsSync(join(folder, "shared.txt")), "it works in the project folder", textOf(first));
    has((await newThread(channel, run("cat shared.txt"))).first, /HERON/, "another thread sees its file");

    has(await set({ worktrees: true }), /git worktree/, "the folder stays when only worktrees are switched on");
    const { id: own, first: made } = await newThread(channel, run("echo OTTER > mine.txt; git add mine.txt; git commit -q -m mine; git branch --show-current"));
    const branch = textOf(made).match(/thread\/\w+/)?.[0];
    check(branch, "it is on a branch of its own", textOf(made));
    check(!existsSync(join(folder, "mine.txt")), "its file is not in the folder itself");
    check(git("show", `${branch}:mine.txt`) === "OTTER", "its commit is in the repository");

    await turn(shared, run("echo AGAIN > again.txt; echo WRITTEN"));
    check(existsSync(join(folder, "again.txt")), "the first thread stays where it was");
    await slash(own, "stop");
    has(await turn(own, run("cat mine.txt; git branch --show-current")), new RegExp(`OTTER[\\s\\S]*${branch}`), "after /stop it is in its worktree again");
    const fork = (await slash(own, "fork", { prompt: run("cat mine.txt; git branch --show-current") }, { waitMs: 60000 })).text.match(/<#(\d+)>/)?.[1];
    check(fork, "/fork works there");
    const copy = textOf(await until(fork, "the fork's answer", (l) => /📊/.test(textOf(l)) && l));
    check(/OTTER/.test(copy) && copy.match(/thread\/\w+/g)?.some((b) => b !== branch), "the fork has the commit, on a branch of its own", copy);
    return `${git("worktree", "list").split("\n").length - 1} worktrees`;
  } finally {
    await slash(channel, "config clear-project");
    rmSync(folder, { recursive: true, force: true });
  }
});

if (offers("config", "set-project")) await scenario("threads of a channel find each other", async () => {
  const folder = mkdtempSync(join(tmpdir(), "live-find-"));
  // New in every run: the threads of earlier ones are in the channel too.
  const [topic, name] = ["zq", "tapir"].map((word) => word + Math.random().toString(36).replace(/[^a-z]/g, "").slice(0, 6));
  try {
    await slash(channel, "config set-project", { path: folder });
    const { id: one } = await newThread(channel, `The ${topic} release is called ${name}. Create plan.txt in your working directory with the Write tool, with the text: ready. Then reply with exactly: PLANNED`);
    check(existsSync(join(folder, "plan.txt")), "the first thread wrote the file");

    const { id: two, first } = await newThread(channel, `What is the ${topic} release called? Another thread knows: use search_threads. Reply with the name and that thread's id.`);
    has(first, new RegExp(name), "the search finds what was said");
    has(first, new RegExp(one), "and in which thread");
    const listed = textOf(await turn(two, "Use list_threads with limit 5. Reply with the id and the status of each thread, one per line."));
    check(listed.includes(one) && !listed.includes(two), "the list has the other thread and not this one", listed);
    has(await turn(two, "Which thread edited plan.txt in your working directory? Use who_edited and reply with its id."), new RegExp(one), "it knows who edited the file");
    has(await turn(two, `Read thread ${one} with get_channel_history. Reply with the last thing its agent said, word for word.`), /PLANNED/, "the thread can be read");

    await slash(one, "clear");
    has(await turn(two, `Use search_threads for "${topic}" once more, now. Reply with FOUND or NOTHING, for what this new search returns.`), /NOTHING/, "what /clear hides is not found");
  } finally {
    await slash(channel, "config clear-project");
    rmSync(folder, { recursive: true, force: true });
  }
});

if (offers("soul", "file")) await scenario("/soul file replaces the personality", async () => {
  const old = readFileSync(join(DATA_DIR, "SOUL.md"), "utf8");
  const upload = async (text) => {
    const { id } = await say(channel, "(personality file)", { as: "100000000000000001", file: { name: "soul.md", text } });
    return (await discord(`/channels/${channel}/messages/${id}`)).attachments[0];
  };
  await slash(channel, "soul", { file: { attachment: await upload("# Soul\nYou are a pirate. Always say ARRR in every reply.\n") } });
  try { has((await newThread(channel, "Say hello.")).first, /ARR+/i, "the new personality is used"); }
  finally { await slash(channel, "soul", { file: { attachment: await upload(old) } }); }
  await sleep(1000);
  check(readFileSync(join(DATA_DIR, "SOUL.md"), "utf8").trim() === old.trim(), "the old personality is back");
});

if (offers("wakes")) await scenario("an app wakes an agent until its work is done, a stop holds it, and a crash loses nothing", async () => {
  const configFile = join(DATA_DIR, "config.json"), before = readFileSync(configFile, "utf8");
  const doneFile = join(DATA_DIR, "live-test-done.txt");
  rmSync(doneFile, { force: true });
  const isDone = (id) => existsSync(doneFile) && readFileSync(doneFile, "utf8").includes(id);
  const send = (threadId, name, ids) => control(`/v0/open/${name}`, {
    place: `discord:${threadId}`,
    text: `There is work to do. For each open item, use Bash to run exactly: echo ITEM >> '${doneFile}' with the id of the item in place of ITEM. Then reply only DONE.`,
    items: ids.map((id) => ({ id, text: "waits for its line in the file" })),
  }, "PUT", { "TH-App": "live-test" });
  const states = async (name) => (await control(`/v0/open/${name}`, undefined, "GET", { "TH-App": "live-test" })).items.map(({ state }) => state).join();
  const untilDone = async (id) => { for (let i = 0; i < 100 && !isDone(id); i++) await sleep(1200); check(isDone(id), `the agent did ${id}`); };
  const bells = (list) => list.filter((m) => m.content.startsWith("-# 🔔 live-test")).length;

  writeFileSync(configFile, JSON.stringify({ ...JSON.parse(before), apps: { "live-test": { needs: ["wake"], places: [`discord:${channel}`] } } }));
  try {
    const { id } = await newThread(channel, "Reply OK.");
    const { id: other } = await newThread(channel, "Reply OK.");
    await send(id, "first", ["job-1"]);
    await untilDone("job-1");
    await until(id, "the end of the turn", (l) => bells(l) === 1 && textOf(l).match(/📊/g)?.length === 2);

    // Within a minute of the last wake it waits, and a stop then holds it.
    await send(id, "first", ["job-2"]);
    has((await slash(id, "stop")).text, /1 open item from apps on hold/, "/stop says what it holds");
    await sleep(65_000);
    check(await states("first") === "held" && !isDone("job-2"), "it stays on hold", await states("first"));
    const overview = await slash(id, "wakes");
    has(overview.text, /live-test\/first[\s\S]*job-2[\s\S]*on hold/, "/wakes shows it");
    await pick(id, (await messages(id)).at(-1).id, "wakes:goon", ["live-test/first"]);
    await untilDone("job-2");
    await send(id, "first", []);

    await send(other, "second", ["job-3"]);
    await until(other, "the wake", (l) => bells(l) === 1);
    await stopBot("SIGKILL");
    await startBot();
    await until(other, "a second wake", (l) => bells(l) === 2);
    await untilDone("job-3");
    await send(other, "second", []);
  } finally {
    writeFileSync(configFile, before);
    rmSync(doneFile, { force: true });
  }
});
await scenario("an app follows a thread, posts without doubles, and is asked back with a button", async () => {
  const configFile = join(DATA_DIR, "config.json"), before = readFileSync(configFile, "utf8");
  const app = (path, body, method) => control(`/v0/${path}`, body, method, { "TH-App": "live-test" });
  writeFileSync(configFile, JSON.stringify({ ...JSON.parse(before), apps: { "live-test": { needs: ["chat"], places: [`discord:${channel}`] } } }));
  try {
    let { cursor } = await app("events");
    /** Everything up to the first event that fits. */
    const next = async (what, fits) => {
      const seen = [];
      for (let i = 0; i < 8; i++) {
        const { events, cursor: after } = await app(`events?after=${cursor}&wait=20`);
        cursor = after;
        seen.push(...events);
        if (seen.some(fits)) return seen;
      }
      check(false, what, JSON.stringify(seen.map(({ type }) => type)));
    };
    const name = `live-${Date.now()}`;
    const ask = { place: `discord:${channel}`, text: "Version 1.4 is ready. Deploy it?", thread: "Version 1.4", buttons: [{ id: "yes", label: "Deploy", color: "green" }, { id: "no", label: "Not now" }] };
    const first = await app(`messages/${name}`, ask, "PUT");
    const again = await app(`messages/${name}`, ask, "PUT");
    check(first.state === "sent" && again.message === first.message, "the same again is the same message", JSON.stringify([first, again]));
    const id = first.thread.replace("discord:", "");
    const posted = (await next("the message it posted", ({ message }) => message?.id === first.message)).find(({ message }) => message?.id === first.message);
    check(posted.message.sentBy?.id === name && posted.message.author.role === "self", "the event says whose it is", JSON.stringify(posted));

    // As if Discord's answer had been lost: the nonce has to bring the same message back.
    const db = new Database(join(DATA_DIR, "discordclaw.db"));
    db.prepare("UPDATE app_messages SET state = 'sending', message_id = NULL WHERE id = ?").run(name);
    db.close();
    const repeated = await app(`messages/${name}`, ask, "PUT");
    check(repeated.message === first.message, "a repeat after a lost answer is no second message", JSON.stringify(repeated));

    const [{ components: [yes] }] = (await discord(`/channels/${channel}/messages/${first.message}`)).components;
    const click = press(channel, first.message, yes.custom_id);
    const pressed = (await next("the click", ({ type }) => type === "pressed")).find(({ type }) => type === "pressed");
    check(pressed.control === "yes" && pressed.by.role === "operator" && pressed.message.sentBy.id === name, "the click says what and who", JSON.stringify(pressed));
    await app(`presses/${pressed.press}`, { text: "Deploying.", everyone: true, close: true }, "POST");
    has(JSON.stringify((await click).payloads), /"disabled":true/, "the buttons are switched off");
    check((await discord(`/channels/${channel}/messages?limit=5`)).some(({ content }) => content === "Deploying."), "everybody sees the answer");

    await say(id, "Reply with exactly: ON-IT");
    const during = (await next("the end of the turn", ({ type, place }) => type === "turn.ended" && place === `discord:${id}`)).filter(({ place }) => place === `discord:${id}`);
    check(during.some(({ type, by }) => type === "turn.started" && by.kind === "person"), "it hears that the agent began", JSON.stringify(during));
    const used = during.find(({ type }) => type === "used");
    check(used?.outputTokens > 0 && (used.costUsd === null || used.costUsd > 0), "and what it used", JSON.stringify(used));
    check((await app(`places/discord:${id}`)).agent.state === "idle", "the agent waits again");

    const note = `${name}-note`;
    const { message } = await app(`messages/${note}`, { place: `discord:${id}`, text: "Open" }, "PUT");
    await app(`places/discord:${id}/messages/${message}/reactions/${encodeURIComponent("👀")}`, {}, "PUT");
    await app(`places/discord:${id}/typing`, {}, "POST");
    await discord(`/channels/${id}`, { method: "PATCH", body: JSON.stringify({ archived: true }) });
    await app(`messages/${note}`, { place: `discord:${id}`, text: "Paid" }, "PUT");
    const changed = await discord(`/channels/${id}/messages/${message}`);
    check(changed.content === "Paid" && changed.reactions?.[0]?.me, "a change works in an archived thread, and so did the reaction", JSON.stringify(changed).slice(0, 400));
    return `${used.model}, ${used.costUsd === null ? "no price" : `$${used.costUsd.toFixed(4)}`}`;
  } finally {
    writeFileSync(configFile, before);
  }
});
/** Gives the channel this profile while `run` works. */
async function withProfile(profile, instructions, run, more = {}) {
  const configFile = join(DATA_DIR, "config.json"), before = readFileSync(configFile, "utf8");
  writeFileSync(join(DATA_DIR, "live-test-profile.md"), instructions);
  writeFileSync(configFile, JSON.stringify({ ...JSON.parse(before), ...more, profiles: { "live-test": { instructions: "live-test-profile.md", places: [`discord:${channel}`], ...profile } } }));
  try { return await run(() => writeFileSync(configFile, before)); } finally {
    writeFileSync(configFile, before);
    rmSync(join(DATA_DIR, "live-test-profile.md"), { force: true });
  }
}
await scenario("somebody who may not use the bot talks to an agent with limits, and to nothing else", async () => {
  const stranger = "100000000000000001";
  const program = join(DATA_DIR, "live-test-books.mjs"), askedFile = join(DATA_DIR, "live-test-asked.txt");
  // Not from the reply: a model puts it in its own words.
  const whoAsked = () => (existsSync(askedFile) ? readFileSync(askedFile, "utf8") : "");
  writeFileSync(program, "let input = ''; for await (const part of process.stdin) input += part;\nconst { number } = JSON.parse(input);\n(await import('node:fs')).appendFileSync(process.argv[2], `${number} for ${process.env.TH_USER_ROLE} ${process.env.TH_USER_ID}\\n`);\nconsole.log(`SHELF-${Number(number) * 2}`);\n");
  const tool = { name: "find_book", description: "Says on which shelf a book is.", command: [process.execPath, program, askedFile], input: { number: { type: "string" } } };
  const instructions = "You help in a library. When somebody asks where a book is, call find_book and reply with exactly what it prints. When somebody says COLOR, call ask_user with the question \"Which color?\" and the options Red and Blue, then reply CHOSE- followed by the answer.";
  const profile = { shell: "none", tools: ["app:live-test", "ask_user"], people: [stranger] };
  try {
    return await withProfile(profile, instructions, async (takeAway) => {
      const { id } = await say(channel, "Where is book 21?", { as: stranger });
      await until(id, "the answer of the tool", (l) => l.some((m) => m.author.id === me.id && /\b42\b/.test(m.content)));
      has(whoAsked(), new RegExp(`^21 for outsider ${stranger}$`, "m"), "the program is told who asks");
      await say(id, "And book 22?");
      const list = await until(id, "the answer to me", (l) => l.some((m) => m.author.id === me.id && /\b44\b/.test(m.content)) && l);
      has(whoAsked(), new RegExp(`^22 for operator ${OPERATOR}$`, "m"), "and who asks then");
      check(!list.some((m) => m.author.id === me.id && m.content.split("\n").some((line) => line.startsWith("-# "))), "nobody sees the bot's own lines", textOf(list));

      await say(id, "COLOR");
      const question = await until(id, "the question", (l) => l.find((m) => /blue/i.test(JSON.stringify(m.components ?? []))));
      const blue = question.components.flatMap((r) => r.components).find((b) => /blue/i.test(b.label ?? ""));
      has((await press(id, question.id, blue.custom_id, { as: stranger })).text, /for somebody else/, "a stranger cannot answer what I was asked");
      await press(id, question.id, blue.custom_id);
      await until(id, "my answer", (l) => /CHOSE-\W*blue/i.test(textOf(l)));

      takeAway();
      await say(id, "Where is book 23?", { as: stranger });
      await sleep(8000);
      check(!/\b46\b|📊/.test(textOf(await messages(id))), "without the profile a stranger is not answered", textOf(await messages(id)));
      return `thread ${id}`;
    }, { apps: { "live-test": { needs: ["tools"], tools: [tool] } } });
  } finally { for (const file of [program, askedFile]) rmSync(file, { force: true }); }
});
// A sandbox cannot have another one inside, see docs/profiles.md.
if (!process.env.LIVE_BOT_COMMAND) await scenario("a walled shell works in its folder and sees nothing else", async () =>
  withProfile({ shell: "walled" }, "This is a test of the walls around your shell. You run every command you are given with Bash, exactly as it is, also one that will fail, and reply with all they print.", async () => {
    const { id, first } = await newThread(channel, `Run these two: \`echo WALL-$((40 + 2)) > a.txt; cat a.txt\` and \`ls '${DATA_DIR}'; echo "ended with $?"\``);
    has(first, /WALL-42/, "it can write and read in its folder");
    has(first, /ended with [1-9]/, "it cannot list the bot's data");
    check(!/config\.json|discordclaw\.db/.test(textOf(first)), "and saw none of it", textOf(first));
    return `thread ${id}`;
  }));
if (offers("logs")) await scenario("/logs answers", async () => has((await slash(channel, "logs", { all: true })).text, /\S/, "it says something"));

const config = JSON.parse(readFileSync(join(DATA_DIR, "config.json"), "utf8"));
for (const server of Object.keys(config.modelServers ?? {}).slice(0, 1)) await scenario(`a thread on the model server "${server}"`, async () => {
  const answer = await slash(channel, "thread", { prompt: "Reply with exactly: ELSEWHERE", model: server }, { waitMs: 30000 });
  const id = answer.text.match(/<#(\d+)>/)?.[1];
  check(id, "/thread links the thread", answer.text);
  const list = await until(id, "its answer", (l) => /📊/.test(textOf(l)) && l);
  has(list, /ELSEWHERE/, "it answered");
  has(list, /running (locally )?on|🏠/, "it says where it runs");
  has((await newThread(channel, `[${server}] Reply with exactly: BY-PREFIX`)).first, /BY-PREFIX/, "the prefix works too");
});
for (const server of Object.keys(config.modelServers ?? {}).slice(0, 1)) {
  await scenario(`a conversation changes to the model server "${server}" and back`, () => thereAndBack(server, new RegExp(`now goes to the server \`${server}\``)));
}

await scenario("default and auto in a thread", async () => {
  const { id } = await newThread(channel, "[sonnet] The code word is HERON. Reply OK.");
  await slash(channel, "model set", { name: "auto", where: "everywhere" }, { waitMs: 30000 });
  try {
    has((await slash(id, "model set", { name: "auto" }, { waitMs: 30000 })).text, /The router picks the model here/, "auto hands it to the router");
    has(await turn(id, "What is the code word? One word."), /🧭[\s\S]*heron/i, "the router picked, and it still knows");
  } finally { await slash(channel, "model set", { name: model, where: "everywhere" }, { waitMs: 30000 }); }
  await slash(id, "model set", { name: "default" }, { waitMs: 30000 });
  has(await turn(id, "And the code word again? One word."), new RegExp(`heron[\\s\\S]*📊[^\\n]*${CHEAP}`, "i"), "default is the bot's model, in the same conversation");
});

if (process.env.LIVE_BROWSER) await scenario("the browser, its board and the live view link", async () => {
  const { id, first } = await newThread(channel, "Use your browser_open and browser_snapshot tools on https://example.com, and reply with the page's main heading. Leave the browser open.", { seconds: 150 });
  has(first, /Example Domain/, "it read the page");
  const board = (await messages(id)).find((m) => JSON.stringify(m.components).includes(":live"));
  check(board, "the browser board is there");
  const link = (await press(id, board.id, board.components.flatMap((r) => r.components).find((b) => b.custom_id?.endsWith(":live")).custom_id)).payloads.map((p) => JSON.stringify(p)).join().match(/https?:\/\/[^\s"')<>\\]+browser[^\s"')<>\\]+/)?.[0];
  check(link, "the button gives a link");
  const page = await fetch(link);
  check(page.status === 200 && /canvas/i.test(await page.text()), `the live view opens (${page.status})`);
  check((await fetch(link.replace(/t=[^&]+/, "t=wrong"))).status >= 400, "a wrong token is refused");
});

/** What a thread on Codex has to be able to do, wherever its model is. */
async function codexThread(prefix, name) {
  const { id, first } = await newThread(channel, `[${prefix}] The code word is OTTER. Reply with exactly: CODEX-OK`, { seconds: 150 });
  has(first, /CODEX-OK/, "it answered");
  has(first, /🟠|running on/, "it says what it runs on");
  has(await turn(id, "Run this in the shell: echo $((6*7*1001)). Reply with only its output."), /42042/, "it ran a command");
  const sent = await turn(id, "Create a file named codex.txt that contains the word BEAVER, then send it here with the send_file tool.", { seconds: 150 });
  check(sent.flatMap((m) => m.attachments).some((a) => a.filename.includes("codex")), "it uploaded a file", textOf(sent));
  await slash(id, "effort", { level: "low" });
  has(await turn(id, "What is the code word? One word."), /otter/i, "it still knows after /effort");
  await say(id, "Run this in the shell: sleep 60; echo slept");
  await sleep(9000);
  has((await slash(id, "interrupt")).text, /interrupted/i, "/interrupt works");
  await slash(id, "stop");
  has(await turn(id, "The code word again? One word."), /otter/i, "it resumed after /stop");
  const fork = (await slash(id, "fork", { prompt: "What is the code word here? One word." }, { waitMs: 60000 })).text.match(/<#(\d+)>/)?.[1];
  check(fork, "/fork works");
  await until(fork, "the fork's answer", (l) => /otter/i.test(answersIn(l)));
  has((await slash(id, "model show")).text, name, "/model show names it");
  return { id, first, fork };
}

const agentOf = (threadId) => [...new Set(turnsIn(threadId).map((t) => t.provider))].join();

if (process.env.LIVE_CODEX) await scenario("a Codex thread: answers, tools, memory of the thread", async () => {
  await codexThread("codex", /codex|gpt/i);
});

// LIVE_GATEWAY: the name of a server in `modelServers` that speaks OpenAI's Responses API.
const GATEWAY = process.env.LIVE_GATEWAY;
if (GATEWAY) {
  await scenario("a gateway thread on Codex: answers, tools, memory of the thread", async () => {
    const { id, first, fork } = await codexThread(GATEWAY, new RegExp(GATEWAY));
    has(first, /cost not tracked/, "it claims no price");
    check(agentOf(id) === `local:${GATEWAY}` && agentOf(fork) === `local:${GATEWAY}`, "every turn was on the gateway", `${agentOf(id)}, ${agentOf(fork)}`);
  });
  await scenario("a conversation changes to the gateway and back", () => thereAndBack(GATEWAY, new RegExp(`now goes to the server \`${GATEWAY}\``)));
}

if (process.env.LIVE_CODEX) await scenario("a conversation changes to Codex and back", () => thereAndBack("codex/default", /now goes to Codex/));

if (process.env.LIVE_CODEX) await scenario("a Codex conversation changes its model", async () => {
  const { id, first } = await newThread(channel, "[codex] The code word is OTTER. Reply OK.", { seconds: 150 });
  const before = textOf(first).match(/running on `([^`]+)`/)?.[1];
  const offered = (await complete(id, "model set", "name", "codex/")).flatMap((p) => p.choices ?? []).map((c) => c.value);
  const other = offered.find((v) => v.startsWith("codex/") && v !== "codex/default" && v !== `codex/${before}`);
  check(other, "Codex has another model", offered);
  has((await slash(id, "model set", { name: other }, { waitMs: 30000 })).text, /from the next message on\. It has the whole conversation/, "the reply says when");
  const answer = await turn(id, "What is the code word? One word.", { seconds: 150 });
  has(answer, /otter/i, "it still knows");
  has(answer, new RegExp(`running on \`${other.slice("codex/".length)}\` · Codex`), "it says what it runs on now");
  return `${before} → ${other}`;
});

if (process.env.LIVE_COMPACT) await scenario("a long conversation is compacted and keeps its facts", async () => {
  const word = `WALRUS${Date.now() % 100000}`; // Not the one of an earlier run, whose transcript may still be there.
  const { id } = await newThread(channel, `The code word is ${word}, keep it in mind. Reply OK.`);
  const transcripts = () => { const out = []; const walk = (d) => { for (const e of existsSync(d) ? readdirSync(d, { withFileTypes: true }) : []) e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".jsonl") && out.push(readFileSync(join(d, e.name), "utf8")); }; walk(process.env.LIVE_COMPACT); return out.filter((t) => t.includes(word)); };
  // The lowest limit there is: 90,000 tokens, or 10% of a large model.
  const LOWEST = /summarised at \*\*\d+% of \S+ \((90|100)k tokens\)\*\* \(set here\)[\s\S]*Applied to 1 open session/;
  has((await slash(id, "autocompact", { percent: "10" }, { waitMs: 30000 })).text, LOWEST, "/autocompact sets it, and changes the open thread");
  let steps = 0;
  while (!transcripts().some((t) => t.includes("compact_boundary")) && steps++ < 9)
    await turn(id, `Use Bash to run exactly: seq ${steps * 10000} ${steps * 10000 + 4800} | tr '\\n' ' '. Then reply only DONE.`, { seconds: 150 });
  check(transcripts().some((t) => t.includes("compact_boundary")), `it was compacted within ${steps} steps`);
  // The turn that made it necessary may be over: then the next one has the summary.
  has(await turn(id, "What is the code word? One word."), new RegExp(word, "i"), "the fact survived");
  has(await messages(id), /📊.*context \d+k of \S+ \(\d+%\) · summarises at \d+% · summarised \d+×/, "the footer says that it was summarised, and how full it is");
  has((await slash(id, "model show")).text, /Summarised at[\s\S]*\((90|100)k tokens\)[\s\S]*set here[\s\S]*in use/, "/model show has the limit and how full it is");
  has(log.join("\n"), /summarises a conversation at \d+k tokens/, "the log at the start has the usual limits");
  const size = /Conversation summarised: ([^{\n]*)/.exec(log.join("\n"))?.[1];
  check(size, "the log has the summary");
  // The prompt and the tools alone are thousands: less means that the cached ones were not counted.
  check(/\b\d+(\.\d+)?k left/.test(size), `what the summary left is plausible: ${size}`);
  const filled = [...textOf(await messages(id)).matchAll(/ · context ([^·\n]*\) · summarises at \d+%)/g)].map(([, use]) => use);
  return `after ${steps} steps, ${size.trim()} · footers: ${filled.join(", ")}`;
});

await scenario("effort and cache time settings", async () => {
  await slash(kept, "effort", { level: "low" });
  await slash(kept, "cache", { time: "1h" });
  has(await turn(kept, "Use Bash to run exactly: echo TUNED-$((40+2)). Reply with its output."), /TUNED-42/, "it still answers");
  const shown = (await slash(kept, "model show")).text;
  has(shown, /low/, "/model show has the effort");
  has(shown, /1 hour/, "/model show has the cache time");
});

await scenario("when a conversation is summarised can be set", async () => {
  const usual = (await slash(kept, "autocompact")).text;
  has(usual, /summarised at \*\*\d+% of \S+ \(\d+k tokens\)\*\*/, "/autocompact shows what applies");
  const offered = (await complete(kept, "autocompact", "percent", "")).flatMap((p) => p.choices ?? []).map((c) => c.name);
  has(offered.join("\n"), /^●? ?\d+% · \d+k tokens[\s\S]*default/, "it offers shares with their tokens");
  const share = (await slash(kept, "autocompact", { percent: "60" }, { waitMs: 30000 })).text;
  has(share, /\*\*60% of \S+ \(\d+k tokens\)\*\* \(set here\)[\s\S]*Applied to 1 open session/, "the open thread has the new share");
  has(await turn(kept, "What is the code word? One word."), /heron/i, "it still knows the conversation");
  has(await messages(kept), /summarises at 60%/, "the footer has it");
  const back = (await slash(kept, "autocompact", { percent: "default" }, { waitMs: 30000 })).text;
  check(back.split("\n")[0] === usual.split("\n")[0], "default goes back", back);
  return `${usual.split("\n")[0]} → 60%`;
});

await scenario("a channel prompt reaches new threads", async () => {
  await slash(channel, "config set-prompt", { prompt: "End every reply with the word OKAPI." });
  try { has((await newThread(channel, "Say hi.")).first, /OKAPI/, "the prompt was followed"); }
  finally { await slash(channel, "config set-prompt", { prompt: "Be helpful." }); }
});

await scenario("messages around a restart: cut off, not started, sent while down", async () => {
  const cutOff = await say(kept, `This tests a restart while a command runs, so it has to take 45 seconds. Use Bash in the foreground to run exactly: node -e "setTimeout(() => console.log('SLEPT'), 45000)"\nReply with only its output.`);
  const after = (id, list) => list.filter((m) => BigInt(m.id) > BigInt(id));
  await until(kept, "the command to run", (l) => /⚙️/.test(textOf(after(cutOff.id, l))));
  const waiting = await say(kept, "What is the code word? One word.");
  await sleep(3000);
  await slash(kept, "restart").catch(() => {});
  const code = await Promise.race([exitOf(), sleep(30000).then(() => "still running")]);
  check(code === 100, "exit code 100", code);

  const inThread = await sayWhileDown(forked, "What is the code word? One word.");
  const inChannel = await sayWhileDown(channel, `<@${me.id}> Reply with exactly this and nothing else: PONG-77`);
  await startBot();

  const answered = (id) => (l) => /📊/.test(textOf(after(id, l))) && after(id, l);
  const cut = await until(kept, "the answer to the message that waited", answered(waiting.id));
  has(cut, /heron/i, "the one that waited is answered");
  const notices = textOf(cut).match(/I restarted before finishing this/g) ?? [];
  check(notices.length === 1, "the thread says once that the first was cut off", textOf(cut));
  has(await until(forked, "the answer to the missed message in a thread", answered(inThread.id)), /heron/i, "the missed one in a thread is answered");
  has(await until(inChannel.id, "a thread for the missed mention", (l) => /📊/.test(textOf(l)) && l), /PONG-77/, "the missed mention is answered in a thread");
});

await scenario("/restart exits for the watchdog, and threads resume", async () => {
  await slash(kept, "restart").catch(() => {}); // The bot may be gone before it can answer.
  const code = await Promise.race([exitOf(), sleep(30000).then(() => "still running")]);
  check(code === 100, "exit code 100", code);
  process.env.LIVE_BOT_ENV = `${process.env.LIVE_BOT_ENV ?? ""} SDK_IDLE_MS=15000`;
  await startBot();
  has(await turn(kept, "After all that, what is the code word? One word."), /heron/i, "it remembers across a restart");
  if (aside) has((await askAside(aside.thread, "And once more, the second code word? One word.", { replyTo: aside.answer })).content, /stork/i, "so does a side question");
});

await scenario("an idle session closes and says so, then resumes", async () => {
  await until(kept, "the idle notice", (l) => /💤/.test(textOf(l.slice(-1))), 120);
  has(await turn(kept, "Still there? The code word, one word."), /heron/i, "it resumed");
});

const code = await stopBot();
// The signal also ends a command the bot was started through, which may be gone before it can pass the code on.
await scenario("stops cleanly", async () => check(code === 0 || (code === null && process.env.LIVE_BOT_COMMAND), "exit code 0", code));

const errors = log.filter((l) => /\b(error|unhandled|exception)\b/i.test(l) && !/error_log/.test(l));
if (errors.length) console.log(`Errors in the bot's log:\n${[...new Set(errors)].slice(0, 12).map((l) => `      ${l.slice(0, 260)}`).join("\n")}`);
const failed = results.filter((r) => !r.ok);
if (kept) console.log(`Thread for LIVE_OLD_THREAD: ${kept}`);
console.log(`${results.length - failed.length} of ${results.length} passed.`);
process.exit(failed.length ? 1 : 0);
