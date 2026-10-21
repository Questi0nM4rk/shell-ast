// findExecCalls — the commands a `find` call runs through -exec, -execdir,
// -ok and -okdir.
//
// find does not fit the wrapper model: its expression holds any number of
// primaries (`-name x -exec rm {} \; -exec chmod 777 {} \;`), so a single
// `wrapped` result would hide every clause after the first. This returns one
// clause per primary, in source order, each with a synthetic CallExpr that
// works with resolveFlags / unwrapCall / unwrapDeep like any other call.
//
// Over-approximation: a word spelled `-exec` that is really the argument of
// another primary (`-name -exec`) is reported as a clause; a security
// consumer would rather see one extra clause than miss one.

import { resolveFlags, wordToLit } from "../flags.js";
import type { CallExprNode, Word } from "../types.js";
import type { UnwrappedCall } from "./types.js";

export type FindExecPrimary = "-exec" | "-execdir" | "-ok" | "-okdir";

export interface FindExecClause {
  primary: FindExecPrimary;
  /** `;` runs the command once per file, `+` batches (valid only straight
   *  after `{}`), null when the clause has no terminator (find rejects it). */
  terminator: ";" | "+" | null;
  /** Synthetic CallExpr of the words between the primary and its terminator;
   *  `{}` stays in place. Never empty. */
  call: CallExprNode;
}

const PRIMARIES: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** The clauses of a `find` call. Accepts a CallExpr or an UnwrappedCall; a
 *  `wrapped` result is read through its inner call (`sudo find / -exec rm {} \;`
 *  after `unwrapCall`). Returns `[]` when the call is not `find` — a raw
 *  `sudo find …` CallExpr is not, so unwrap it first (the last `unwrapDeep`
 *  layer works). */
export function findExecCalls(target: CallExprNode | UnwrappedCall): FindExecClause[] {
  const call =
    "kind" in target
      ? target.kind === "wrapped"
        ? target.innerRaw
        : target.raw
      : target;
  const resolved = resolveFlags(call);
  if (!resolved || basename(resolved.cmd) !== "find") return [];

  const words = call.args.slice(1);
  const out: FindExecClause[] = [];
  let i = 0;
  while (i < words.length) {
    const lit = wordToLit(words[i] as Word);
    if (lit === null || !PRIMARIES.has(lit)) {
      i++;
      continue;
    }
    const inner: Word[] = [];
    let terminator: ";" | "+" | null = null;
    i++;
    for (; i < words.length; i++) {
      const w = words[i] as Word;
      const t = wordToLit(w);
      if (t === ";") {
        terminator = ";";
        i++;
        break;
      }
      if (
        t === "+" &&
        inner.length > 0 &&
        wordToLit(inner[inner.length - 1] as Word) === "{}"
      ) {
        terminator = "+";
        i++;
        break;
      }
      inner.push(w);
    }
    const first = inner[0];
    const last = inner[inner.length - 1];
    if (!first || !last) continue;
    out.push({
      primary: lit as FindExecPrimary,
      terminator,
      call: {
        type: "CallExpr",
        assigns: [],
        args: inner,
        pos: first.pos,
        end: last.end,
      },
    });
  }
  return out;
}

function basename(s: string): string {
  return s.slice(s.lastIndexOf("/") + 1);
}
