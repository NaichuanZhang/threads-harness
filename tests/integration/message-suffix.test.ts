import { expect, it } from "vitest";
import { parseSuffix } from "../../src/bot/suffix.js";

it.each([
  ["what does this do? btw", "what does this do?"],
  ["what does this do. btw", "what does this do."],
  ["Stop! BTW", "Stop!"],
  ["what does this do?btw", "what does this do?"],
  ["what does this do, btw", "what does this do"],
  ["what does this do; btw.", "what does this do"],
  ["what does this do\nbtw", "what does this do"],
  ["line one\nline two\n  btw.  ", "line one\nline two"],
  ["what does this do? btw queue", "what does this do?"],
  ["what does this do\nbtw q", "what does this do"],
  ["这个函数是做什么的？ btw", "这个函数是做什么的？"],
  ["这个函数是做什么的，btw", "这个函数是做什么的"],
])("%j is a side question", (typed, text) => {
  expect(parseSuffix(typed)).toEqual({ kind: "btw", text });
});

it.each([
  ["try it with sqlite. fork", "try it with sqlite."],
  ["try it with sqlite\nFork", "try it with sqlite"],
])("%j is for a fork", (typed, text) => {
  expect(parseSuffix(typed)).toEqual({ kind: "fork", text });
});

it.each([
  "btw fix this",
  "btw",
  ". btw",
  "\nbtw",
  "what does this do btw",
  "I mean the btw. command",
  "read the faq. q",
  "clean the fork",
  "make a pitchfork",
  "use a spoon, not a fork",
  "look at foo.btw.ts",
  "",
])("%j stays as it is", (typed) => {
  expect(parseSuffix(typed)).toBeUndefined();
});
