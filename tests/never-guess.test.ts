// A resolution is never a guess: where the text does not fix what runs, the
// result is opaque, and a command that does run is never hidden behind a
// neighbour. Each case was a wrong answer once. Strings are parsed, never run.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  findCalls,
  findExecCalls,
  isShellInterpreter,
  ParseSizeError,
  parse,
  scriptToParse,
  type UnwrappedCall,
  unwrapDeepParsed,
  wordToLit,
} from "../src/index.js";
import { splitEnvString } from "../src/wrappers/env-split.js";

const show = (u: UnwrappedCall): string => {
  if (u.kind === "wrapped-script") return `script:${u.script}`;
  if (u.kind === "wrapped-opaque") return `opaque:${u.wrapper}:${u.reason}`;
  return `${u.cmd} ${u.args.map(String).join(" ")}`.trim();
};

/** Each call's chain, one string per call. */
async function chains(src: string): Promise<string[]> {
  const out: string[] = [];
  for (const call of findCalls(await parse(src))) {
    out.push((await unwrapDeepParsed(call, parse)).map(show).join(" > "));
  }
  return out;
}

/** The chain of each `find -exec` clause of the first call. */
async function clauses(src: string): Promise<string[]> {
  const call = findCalls(await parse(src))[0]!;
  const out: string[] = [];
  for (const clause of findExecCalls(call)) {
    out.push((await unwrapDeepParsed(clause.call, parse)).map(show).join(" > "));
  }
  return out;
}

test("zsh repeat: a negated pipeline or a block is opaque, and repeat is a shell", async () => {
  expect(await chains("repeat 1 ! rm x")).toEqual(["opaque:repeat:dynamic-script"]);
  expect(await chains("repeat 1 { rm x }")).toEqual(["opaque:repeat:dynamic-script"]);
  expect(isShellInterpreter("repeat")).toBe(true);
});

test("watch -x runs an argv, with no shell between", async () => {
  expect(await chains(`watch -x rm "a;b"`)).toEqual(["rm a;b"]);
  expect(await chains(`watch -n1 -x sh -c "rm x"`)).toEqual([
    "sh rm x > script:rm x > rm x",
  ]);
});

test("xargs: the value of a long option is not read as -i", async () => {
  const [chain] = await chains("xargs -I% --arg-file -i sh -c 'rm %'");
  expect(chain?.endsWith("opaque:sh:dynamic-script")).toBe(true);
});

test("find -exec: a primary spelled as a file name does not hide the next clause", async () => {
  expect(await clauses(String.raw`find . -name -exec -o -exec rm {} \;`)).toEqual([
    "-o rm {}",
    "rm {}",
  ]);
});

test("find -exec: `{}` where it can run is not a literal", async () => {
  expect(await clauses(String.raw`find . -exec sh -c 'rm {}' \;`)).toEqual([
    "opaque:sh:dynamic-script",
  ]);
  expect(await clauses(String.raw`find . -exec {} \;`)).toEqual([
    "opaque:$(...):dynamic-command",
  ]);
  expect(await clauses("find . -exec rm -rf {} +")).toEqual(["rm {}"]);
});

test("a command substitution in an array index or beside an empty slice is found", async () => {
  expect(await chains("a=([$(rm x)]=y)")).toContain("rm x");
  expect(await chains('echo "${X::2}" "${X//}" $(rm x)')).toContain("rm x");
});

test("watch -xn1: the argv flag is found inside a cluster", async () => {
  expect(await chains(`watch -xn1 rm "a; b"`)).toEqual(["rm a; b"]);
});

test("the size limit counts a leading BOM", async () => {
  const text = `﻿#${"a".repeat(999_999)}`;
  await expect(parse(text)).rejects.toBeInstanceOf(ParseSizeError);
});

// env splits the -S string itself and runs no shell. The expected words are
// what GNU env 9.12 hands to the command for each string.
test("env -S: the layer is an env call of the split words, each quoted", async () => {
  const last = async (src: string) => (await chains(src))[0]?.split(" > ").at(-1);
  // `;` and `>` are arguments of echo, each its own word, and so is the word
  // after the string.
  for (const [src, script, args] of [
    ["env -S 'echo ;' rm", "env 'echo' ';' 'rm'", [";", "rm"]],
    [
      "env -S 'echo >' blocked-marker",
      "env 'echo' '>' 'blocked-marker'",
      [">", "blocked-marker"],
    ],
  ] as const) {
    const call = findCalls(await parse(src))[0]!;
    const [layer, inner] = await unwrapDeepParsed(call, parse);
    expect(layer?.kind === "wrapped-script" && layer.script).toBe(script);
    expect(inner?.kind === "wrapped" && [inner.cmd, inner.args]).toEqual([
      "echo",
      args,
    ]);
  }
  // env's own options, before the string or in it, still decide what runs.
  expect(await last("env -S '--help rm x'")).toBe("env rm x");
  expect(await last("env -0S 'rm x'")).toBe("env rm x");
  expect(await last("env -i -u0 -S 'rm x' y")).toBe("rm x y");
  expect(await last(`env -S "echo" marker`)).toBe("echo marker");
  expect(await chains(`env -S "bash -c" "echo hello"`)).toEqual([
    "script:env 'bash' '-c' 'echo hello' > bash echo hello > script:echo hello > echo hello",
  ]);
  // env reads the split words as its own arguments again.
  expect(await last("env -S '-i FOO=bar rm -rf x'")).toBe("rm x");
  // `\_` breaks a word, `\"` is a quote character, `#` opens a comment.
  expect(await last(String.raw`env -S 'rm\_-rf\_/'`)).toBe("rm /");
  expect(await last(String.raw`env -S 'cat \"a "b c" # d'`)).toBe('cat "a b c');
  // ${NAME} is one unknown word, never split again.
  expect(await last("env -S 'rm ${X} y'")).toBe("rm Symbol(shell-ast.DYNAMIC) y");
});

test("env -S: a string env itself rejects is opaque", async () => {
  for (const str of [
    "rm $X",
    String.raw`rm a\qb`,
    "rm 'x",
    String.raw`rm "a\cb"`,
    "rm x\\",
  ]) {
    expect([
      str,
      await chains(`env -S ${JSON.stringify(str).replaceAll("$", "\\$")}`),
    ]).toEqual([str, ["opaque:env:dynamic-script"]]);
  }
});

test("scriptToParse is the layer's script, the text innerAst was parsed from", async () => {
  const call = findCalls(await parse("env -S 'echo ;' rm"))[0]!;
  const [layer] = await unwrapDeepParsed(call, parse);
  if (layer?.kind !== "wrapped-script") throw new Error("not a script");
  expect(scriptToParse(layer)).toBe("env 'echo' ';' 'rm'");
  expect(layer.script).toBe(scriptToParse(layer));
  expect(layer.innerAst).toEqual(await parse(layer.script));
});

// tests/fixtures/env-split.jsonl is recorded from GNU env 9.12: the words it
// hands to a command for each -S string, or null when it rejects the string.
test("env -S: the split words, read back by the shell parser, are env's own", async () => {
  const lines = readFileSync(
    new URL("./fixtures/env-split.jsonl", import.meta.url),
    "utf8"
  )
    .split("\n")
    .filter((line) => line !== "");
  expect(lines.length).toBe(37);
  for (const line of lines) {
    const { str, words } = JSON.parse(line) as { str: string; words: string[] | null };
    const split = splitEnvString(str);
    if (split === null || words === null) {
      expect([str, split]).toEqual([str, words]);
      continue;
    }
    const call = findCalls(await parse(["x", ...split].join(" ")))[0]!;
    expect([str, call.args.slice(1).map(wordToLit)]).toEqual([str, words]);
  }
});
