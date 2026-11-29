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
import { fillReplacement } from "./unwrap.js";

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
  // Every word spelled like a primary opens a clause, also one inside another
  // clause: in `-name -exec -o -exec rm {} \;` the first `-exec` is a file
  // name, and skipping past its "clause" would hide the real one.
  for (let at = 0; at < words.length; at++) {
    const lit = wordToLit(words[at] as Word);
    if (lit === null || !PRIMARIES.has(lit)) continue;
    const inner: Word[] = [];
    let terminator: ";" | "+" | null = null;
    for (let i = at + 1; i < words.length; i++) {
      const w = words[i] as Word;
      const t = wordToLit(w);
      if (t === ";") {
        terminator = ";";
        break;
      }
      if (
        t === "+" &&
        inner.length > 0 &&
        wordToLit(inner[inner.length - 1] as Word) === "{}"
      ) {
        terminator = "+";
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
        // find writes the file name over `{}`, so where `{}` can run (the
        // command name, the words of a wrapper such as `sh -c '… {}'`) the
        // word is not a literal.
        args: fillReplacement(inner, "{}"),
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
