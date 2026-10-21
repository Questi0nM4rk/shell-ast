// findAliasUses — calls that an earlier `alias` rewrites.
//
// `alias r='rm -rf'` on one line and `r /tmp/x` on a later one runs `rm`, but
// the call's own words say `r`. Bash expands an alias per input line, so a call
// on the same line as its definition is not rewritten; one on a later line is.
// `shopt -s expand_aliases` is not required here: other shells and interactive
// bash expand without it, so the check over-approximates.

import { DYNAMIC, wordToLit } from "./flags.js";
import type { CallExprNode, ShellNode, Word } from "./types.js";
import { walk } from "./walk.js";

/** A call whose command word is an alias defined by an earlier statement. */
export interface AliasUse {
  /** The alias name (`r`). */
  name: string;
  /** The alias body as shell text (`rm -rf`), or DYNAMIC when the definition is
   *  not a literal (`alias r=$X`). Parse it, or hand it to `unwrapDeepParsed`,
   *  to see the command the call runs; the call's own arguments follow it. */
  script: string | typeof DYNAMIC;
  /** The call that is rewritten (`r /tmp/x`). */
  call: CallExprNode;
  /** The `alias` call that defined it. */
  definition: CallExprNode;
}

interface Definition {
  script: string | typeof DYNAMIC;
  call: CallExprNode;
}

/** `NAME=value` of an `alias` argument: the name, and the body when literal. */
function aliasWord(w: Word): { name: string; script: string | typeof DYNAMIC } | null {
  const first = w.parts[0];
  if (first?.type !== "Lit") return null;
  const eq = first.value.indexOf("=");
  if (eq < 1) return null;
  const lit = wordToLit(w);
  return {
    name: first.value.slice(0, eq),
    script: lit === null ? DYNAMIC : lit.slice(eq + 1),
  };
}

/** Every call in `ast` that an alias defined on an earlier line rewrites, in
 *  source order. `unalias NAME` and `unalias -a` end a definition. */
export function findAliasUses(ast: ShellNode): AliasUse[] {
  const calls: CallExprNode[] = [];
  walk(ast, {
    CallExpr(c) {
      calls.push(c);
    },
  });
  calls.sort((a, b) => a.pos.offset - b.pos.offset);

  const defs = new Map<string, Definition>();
  const out: AliasUse[] = [];
  for (const call of calls) {
    const head = call.args[0] ? wordToLit(call.args[0]) : null;
    if (head === null) continue;
    if (head === "alias") {
      for (const w of call.args.slice(1)) {
        const a = aliasWord(w);
        if (a) defs.set(a.name, { script: a.script, call });
      }
    } else if (head === "unalias") {
      for (const w of call.args.slice(1)) {
        const lit = wordToLit(w);
        if (lit === "-a") defs.clear();
        else if (lit !== null) defs.delete(lit);
      }
    } else {
      const def = defs.get(head);
      if (def && def.call.end.line < call.pos.line) {
        out.push({ name: head, script: def.script, call, definition: def.call });
      }
    }
  }
  return out;
}
