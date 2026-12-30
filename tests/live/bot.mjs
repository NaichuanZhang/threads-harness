// Starts the bot under test, talks to its stand-in, and reads the results back from Discord itself.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const env = parse(readFileSync(join(ROOT, ".env")));
const DATA = resolve(ROOT, env.DISCORDCLAW_DATA_DIR ?? "data");
export const OPERATOR = JSON.parse(readFileSync(join(DATA, "config.json"), "utf8")).discord.operatorUserId;
const SOCKET = join(DATA, "live-test.sock");
/** Which message stands for whom, see stand-in.mjs. */
const SPEAKERS = `${SOCKET}.speakers.json`;
rmSync(SPEAKERS, { force: true });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Discord's API, waiting out rate limits. */
export async function discord(path, init = {}) {
  for (;;) {
    const r = await fetch(`https://discord.com/api/v10${path}`, { ...init, headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "content-type": "application/json", ...init.headers } });
    if (r.status === 429) { await sleep(((await r.json()).retry_after ?? 1) * 1000 + 100); continue; }
    if (!r.ok) throw new Error(`Discord ${r.status} for ${path}`);
    return r.status === 204 ? undefined : r.json();
  }
}

export function onSocket(socketPath, path, body, method = body === undefined ? "GET" : "POST", headers = {}) {
  return new Promise((done, fail) => {
    const req = request({ socketPath, path, method, headers: { "content-type": "application/json", ...headers } }, async (res) => {
      let text = "";
      for await (const c of res) text += c;
      const value = text ? JSON.parse(text) : undefined;
      res.statusCode < 400 ? done(value) : fail(new Error(`${path}: ${text.slice(0, 600)}`));
    });
    req.on("error", fail);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

export const DATA_DIR = DATA;
export const control = (path, body, method, headers) => onSocket(join(DATA, "control.sock"), path, body, method, headers);

let child;
export const log = [];

/** LIVE_BOT_COMMAND wraps the bot's command, for example to run it in a sandbox. */
export async function startBot() {
  rmSync(SOCKET, { force: true });
  const wrap = (process.env.LIVE_BOT_COMMAND ?? "").split(" ").filter(Boolean);
  const command = [...wrap, "/usr/bin/env", `NODE_OPTIONS=--import=${join(ROOT, "tests/live/stand-in.mjs")}`, `LIVE_TEST_SOCKET=${SOCKET}`, ...(process.env.LIVE_BOT_ENV ?? "").split(" ").filter(Boolean),
    "node", "node_modules/tsx/dist/cli.mjs", "src/index.ts"];
  child = spawn(command[0], command.slice(1), { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true });
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => log.push(...String(d).split("\n").filter(Boolean)));
  const running = child;
  for (let i = 0; i < 240; i++) {
    if (running.exitCode !== null) throw new Error(`The bot stopped while starting:\n${log.slice(-15).join("\n")}`);
    if (existsSync(SOCKET) && (await control("/health").catch(() => null))?.status === "ok") return;
    await sleep(250);
  }
  throw new Error(`The bot was not ready after a minute:\n${log.slice(-15).join("\n")}`);
}

/** Resolves with the exit code. */
export async function stopBot(signal = "SIGTERM") {
  if (!child || child.exitCode !== null) return child?.exitCode;
  const gone = new Promise((r) => child.once("exit", (code) => r(code)));
  process.kill(-child.pid, signal);
  const code = await Promise.race([gone, sleep(20000).then(() => "timeout")]);
  if (code === "timeout") process.kill(-child.pid, "SIGKILL");
  return code;
}
export const exitOf = () => (child.exitCode !== null ? Promise.resolve(child.exitCode) : new Promise((r) => child.once("exit", (c) => r(c))));

/** `replyTo`: the id of the message it is a reply to. */
export const say = (channelId, text, { as = OPERATOR, file, replyTo } = {}) => onSocket(SOCKET, "/say", { channelId, text, userId: as, file, replyTo });

/** Post as the operator while the bot is not running. */
export async function sayWhileDown(channelId, text) {
  const mark = `\`t${Math.random().toString(16).slice(2, 8).padEnd(6, "0")}\``;
  const known = existsSync(SPEAKERS) ? JSON.parse(readFileSync(SPEAKERS, "utf8")) : {};
  writeFileSync(SPEAKERS, JSON.stringify({ ...known, [mark]: OPERATOR }));
  return discord(`/channels/${channelId}/messages`, { method: "POST", body: JSON.stringify({ content: `${mark} ${text}` }) });
}

const optionType = (v) => (v?.channel ? 7 : v?.attachment ? 11 : typeof v === "number" ? 4 : typeof v === "boolean" ? 5 : 3);
/** slash(channel, "model set", { name: "…" }) → everything the bot answered, as one text plus the raw payloads. */
export async function slash(channelId, command, options = {}, { as = OPERATOR, waitMs } = {}) {
  const [name, sub] = command.split(" ");
  const values = Object.entries(options).map(([k, value]) => ({ name: k, type: optionType(value), value: value?.channel ?? value?.attachment?.id ?? value }));
  const channels = Object.values(options).filter((v) => v?.channel).map((v) => [v.channel, { id: v.channel, type: 0, name: "c", permissions: "0" }]);
  const attachments = Object.values(options).filter((v) => v?.attachment).map((v) => [v.attachment.id, v.attachment]);
  const resolved = { ...(channels.length ? { channels: Object.fromEntries(channels) } : {}), ...(attachments.length ? { attachments: Object.fromEntries(attachments) } : {}) };
  const data = { id: "1", name, type: 1, options: sub ? [{ name: sub, type: 1, options: values }] : values, resolved };
  return answer(await onSocket(SOCKET, "/interact", { channelId, userId: as, type: 2, data, waitMs }));
}
export const press = async (channelId, messageId, customId, { as = OPERATOR } = {}) =>
  answer(await onSocket(SOCKET, "/interact", { channelId, messageId, userId: as, type: 3, data: { custom_id: customId, component_type: 2 } }));
/** Pick from a menu in a message. */
export const pick = async (channelId, messageId, customId, values, { as = OPERATOR } = {}) =>
  answer(await onSocket(SOCKET, "/interact", { channelId, messageId, userId: as, type: 3, data: { custom_id: customId, component_type: 3, values } }));
/** Send in the form a button opened. `inputs` has, for each of its fields, what Discord would send. */
export const submit = async (channelId, messageId, modal, inputs, { as = OPERATOR } = {}) => {
  const components = modal.components.map((label, i) => ({ type: 18, id: i + 1, component: { id: 50 + i, type: label.component.type, custom_id: label.component.custom_id, ...inputs[i] } }));
  return answer(await onSocket(SOCKET, "/interact", { channelId, messageId, userId: as, type: 5, data: { custom_id: modal.custom_id, components, resolved: {} } }));
};
/** Right-click a message, choose "Ask about this message", and send in the form that opens. */
export async function askAbout(channelId, messageId, question, { as = OPERATOR } = {}) {
  const message = await discord(`/channels/${channelId}/messages/${messageId}`);
  const data = { id: "1", name: "Ask about this message", type: 3, target_id: messageId, resolved: { messages: { [messageId]: message } } };
  const opened = answer(await onSocket(SOCKET, "/interact", { channelId, userId: as, type: 2, data }));
  const modal = opened.payloads.find((p) => p.type === 9);
  if (!modal) throw new Error(`No form opened: ${opened.text}`);
  return submit(channelId, undefined, modal, [{ value: question }], { as });
}
export const complete = (channelId, command, option, typed) => {
  const [name, sub] = command.split(" ");
  const focused = [{ name: option, type: 3, value: typed, focused: true }];
  return onSocket(SOCKET, "/interact", { channelId, userId: OPERATOR, type: 4, data: { id: "1", name, type: 1, options: sub ? [{ name: sub, type: 1, options: focused }] : focused } });
};
function answer(payloads) {
  const text = payloads.flatMap((p) => [p.content, ...(p.embeds ?? []).flatMap((e) => [e.title, e.description, ...(e.fields ?? []).flatMap((f) => [f.name, f.value])])]).filter(Boolean).join("\n");
  return { text, payloads };
}

/** Oldest first. Empty for a thread that does not exist yet. */
export const messages = async (channelId) =>
  (await discord(`/channels/${channelId}/messages?limit=50`).catch((err) => { if (/ 40[34] /.test(err.message)) return []; throw err; })).reverse();
export const textOf = (list) => list.map((m) => [m.content, ...(m.embeds ?? []).flatMap((e) => [e.title, e.description])].filter(Boolean).join("\n")).join("\n");

/** Wait until check(messages) is truthy, and return that value. */
export async function until(channelId, what, check, seconds = 90) {
  const end = Date.now() + seconds * 1000;
  let last = [];
  while (Date.now() < end) {
    last = await messages(channelId);
    const value = check(last);
    if (value) return value;
    await sleep(1200);
  }
  throw new Error(`Waited ${seconds}s for ${what}. The channel ends with:\n${textOf(last.slice(-6)).slice(-900)}`);
}

const footers = (list) => list.filter((m) => m.content.includes("-# 📊")).length;
/** Send a message and wait for the turn to end (its usage footer). Returns what the bot wrote since. */
export async function turn(channelId, text, { seconds = 120, ...options } = {}) {
  const { id } = await say(channelId, text, options);
  // Only a footer below the message counts: the one of a turn that was just interrupted can come late.
  const since = (list) => list.filter((m) => BigInt(m.id) > BigInt(id));
  return until(channelId, `an answer to "${text.slice(0, 60)}"`, (list) => footers(since(list)) > 0 && since(list), seconds);
}
/** @mention the bot in a channel and return the thread it opens, once the first turn has ended. */
export async function newThread(channelId, text, { seconds = 120, ...options } = {}) {
  const me = await discord("/users/@me");
  const { id } = await say(channelId, `<@${me.id}> ${text}`, options);
  const first = await until(id, `the first answer in a new thread for "${text.slice(0, 50)}"`, (list) => footers(list) > 0 && list, seconds);
  return { id, first };
}
