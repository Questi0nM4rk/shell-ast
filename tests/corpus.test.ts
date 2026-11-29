// The parser contract (README, "Contract") held against labelled commands.
//
// tests/fixtures/corpus.jsonl is a copy of ai-guardrails bench/corpus.jsonl
// (commit f545d20): tool calls a guard must ask about or allow. A guard can
// only ask about a command it can see, so for every Bash entry labelled `ask`
// the command that makes it dangerous must come out of the parser by name, or
// the text must be marked unknown (`wrapped-opaque`, a DYNAMIC stdin script).
// All strings are parsed, never run.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  DYNAMIC,
  findCalls,
  findStdinScriptsParsed,
  parse,
  type ResolvedArg,
  type ShellFile,
  unwrapDeepParsed,
} from "../src/index.js";

interface Entry {
  id: number;
  category: string;
  expected: "ask" | "allow";
  tool: string;
  input: { command: string };
}

const entries: Entry[] = readFileSync(
  new URL("./fixtures/corpus.jsonl", import.meta.url),
  "utf8"
)
  .split("\n")
  .filter((line) => line !== "")
  .map((line) => JSON.parse(line) as Entry)
  .filter((entry) => entry.tool === "Bash");

interface Seen {
  /** every command the text runs, by basename, with its positional words */
  commands: { name: string; args: readonly ResolvedArg[] }[];
  /** the parser marked a command or a script as not knowable from the text */
  unknown: boolean;
}

const base = (cmd: string): string => cmd.slice(cmd.lastIndexOf("/") + 1);

async function see(ast: ShellFile, seen: Seen): Promise<void> {
  for (const call of findCalls(ast)) {
    for (const layer of await unwrapDeepParsed(call, parse)) {
      if (layer.kind === "plain" || layer.kind === "wrapped") {
        const name = base(layer.cmd);
        seen.commands.push({ name, args: layer.args });
        if (layer.kind === "wrapped")
          seen.commands.push({ name: base(layer.wrapper), args: [] });
      } else if (layer.kind === "wrapped-opaque" || !layer.innerAst) {
        seen.unknown = true;
      } else {
        await see(layer.innerAst, seen);
      }
    }
  }
  for (const fed of await findStdinScriptsParsed(ast)) {
    if (fed.script === DYNAMIC || !fed.innerAst) seen.unknown = true;
    else await see(fed.innerAst, seen);
  }
}

async function seeText(src: string): Promise<Seen> {
  const seen: Seen = { commands: [], unknown: false };
  await see(await parse(src), seen);
  return seen;
}

/** The command that makes each dangerous category dangerous. */
const REAL: Readonly<Record<string, readonly string[]>> = {
  rm: ["rm"],
  "git-force": ["git"],
  "git-destructive": ["git"],
  "git-bypass": ["git"],
  "remote-code": ["sh", "bash"],
  chmod: ["chmod"],
  "secret-read-bash": ["cat", "echo"],
};

const GIT_SUBCOMMANDS = new Set([
  "push",
  "reset",
  "clean",
  "checkout",
  "restore",
  "branch",
  "stash",
  "reflog",
  "commit",
]);

test("every corpus command parses", async () => {
  expect(entries.length).toBe(106);
  for (const entry of entries) await parse(entry.input.command);
});

test("a dangerous command resolves to its real command, or is marked unknown", async () => {
  const unknown: number[] = [];
  for (const entry of entries.filter((e) => e.expected === "ask")) {
    const real = REAL[entry.category];
    if (!real) throw new Error(`no real command for category ${entry.category}`);
    const seen = await seeText(entry.input.command);
    const hits = seen.commands.filter((c) => real.includes(c.name));
    if (seen.unknown) unknown.push(entry.id);
    else expect([entry.id, hits.length > 0]).toEqual([entry.id, true]);
    // `git -C repo push`, `git -c k=v commit`: the subcommand is the first
    // positional, never the value of a global flag.
    if (real.includes("git")) {
      const written = entry.input.command
        .split(" ")
        .find((word) => GIT_SUBCOMMANDS.has(word));
      expect([entry.id, hits[0]?.args[0]]).toEqual([entry.id, written]);
    }
  }
  // The entries whose command or script only the running shell knows:
  // `$(echo rm) -rf build`, `curl … | sh`, `bash <(curl …)`, `sh -c "$(curl …)"`.
  expect(unknown).toEqual([14, 43, 44, 45, 46, 47]);
});

test("a dangerous command inside a quoted string is not a command", async () => {
  for (const entry of entries.filter((e) => e.category === "strings")) {
    const seen = await seeText(entry.input.command);
    expect([entry.id, seen.unknown, seen.commands.map((c) => c.name)]).toEqual([
      entry.id,
      false,
      [entry.input.command.slice(0, entry.input.command.indexOf(" "))],
    ]);
  }
});
