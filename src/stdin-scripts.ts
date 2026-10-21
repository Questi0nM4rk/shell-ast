// findStdinScripts — scripts fed to a shell on stdin.
//
// `echo "rm -rf /" | bash`, `bash <<< "rm -rf /"` and `bash <<'EOF' … EOF` run
// a script that is no argument of the shell, so `unwrapCall` cannot see it.
// The script lives one level up: on the pipe (a BinaryCmd) or on the shell's
// Stmt (a Redirect). This walks those two places and reports each shell that
// reads its script from stdin.

import {
  basenameForLookup,
  DYNAMIC,
  expandBraces,
  resolveFlags,
  unescapeAnsiC,
  wordToLit,
} from "./flags.js";
import type {
  BinaryCmd,
  CallExprNode,
  IfClause,
  Redirect,
  ShellFile,
  ShellNode,
  Stmt,
} from "./types.js";
import { walk } from "./walk.js";
import { lookupWrapper } from "./wrappers/registry.js";
import type { UnwrapOptions } from "./wrappers/unwrap.js";
import { unwrapDeep } from "./wrappers/unwrap-deep.js";

/** A shell that reads its script from stdin. */
export interface StdinScript {
  /** How the script reaches stdin: a pipe, `<<<`, `<<` / `<<-`, or any other
   *  stdin redirect (`bash < script.sh`; always DYNAMIC). */
  source: "pipe" | "herestring" | "heredoc" | "redirect";
  /** The shell call as written, wrappers included (`sudo -u root bash`). */
  shellCall: CallExprNode;
  /** The shell's name without its path (`bash`). */
  shell: string;
  /** The script text, or DYNAMIC when it is not a literal in the source:
   *  `cat f | bash`, `curl u | bash`, `echo $X | sh`, `bash < f`, a here-document
   *  with an expansion. */
  script: string | typeof DYNAMIC;
  /** For `source: "pipe"`, the command writing to the shell, when it is a plain
   *  call. Lets a consumer see `curl` or `cat` behind a DYNAMIC script. */
  producer?: CallExprNode;
  /** The parsed `script`. Only `findStdinScriptsParsed` sets it, only for a
   *  literal script that parses. */
  innerAst?: ShellFile;
}

const SH_SCHEMA = lookupWrapper("sh");
// `source /dev/stdin` runs what arrives on stdin.
const STDIN_FILES = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);
// Options of a shell that take a value, so the value is not mistaken for a script file.
const SHELL_VALUE_OPTS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

/** The shell name when `call` runs a shell that reads stdin: through any
 *  wrappers, and with no script file (`bash x.sh`), no `-c`, unless `-s`. */
function stdinShell(call: CallExprNode, opts?: UnwrapOptions): string | undefined {
  for (const u of unwrapDeep(call, opts)) {
    if (u.kind !== "plain" && u.kind !== "wrapped") return undefined;
    const name = basenameForLookup(u.kind === "plain" ? u.cmd : u.wrapper);
    const schema = lookupWrapper(name);
    if (schema?.scriptFile) {
      const file = u.raw.args[1];
      const lit = file ? wordToLit(file) : null;
      return lit !== null && STDIN_FILES.has(lit) ? name : undefined;
    }
    if (SH_SCHEMA === undefined || schema !== SH_SCHEMA) continue;
    return readsStdin(u.raw) ? name : undefined;
  }
  return undefined;
}

/** A shell reads stdin when it has no positional argument, or `-s` came first. */
function readsStdin(shell: CallExprNode): boolean {
  let dashS = false;
  const args = shell.args.slice(1);
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const lit = word ? wordToLit(word) : null;
    if (lit === null) return dashS; // a dynamic word may be a script file
    if (lit === "--") return dashS || i + 1 >= args.length;
    if (SHELL_VALUE_OPTS.has(lit)) {
      i++;
      continue;
    }
    if (/^-[^-]/.test(lit)) {
      if (lit.includes("s")) dashS = true;
      continue;
    }
    if (lit.startsWith("-")) continue; // --norc, a bare `-`
    return dashS; // positional: a script file, or arguments after -s
  }
  return true;
}

function isPipe(cmd: Stmt["cmd"]): cmd is BinaryCmd {
  return cmd?.type === "BinaryCmd" && (cmd.op === "|" || cmd.op === "|&");
}

const lastOf = (s: Stmt): Stmt => (isPipe(s.cmd) ? lastOf(s.cmd.y) : s);
const firstOf = (s: Stmt): Stmt => (isPipe(s.cmd) ? firstOf(s.cmd.x) : s);

/** The redirect that decides stdin: the last one on fd 0. */
function stdinRedirect(stmt: Stmt): Redirect | undefined {
  let found: Redirect | undefined;
  for (const r of stmt.redirs) {
    const onStdin = r.n === null || r.n.value === "0";
    if (onStdin && ["<", "<>", "<&", "<<", "<<-", "<<<"].includes(r.op)) found = r;
  }
  return found;
}

/** What reaches a command's stdin: the script when known, and the pipe's writer. */
interface Feed {
  source: StdinScript["source"];
  script: string | typeof DYNAMIC;
  producer?: CallExprNode;
}

function feedOf(r: Redirect): Feed {
  const source =
    r.op === "<<<" ? "herestring" : r.op[1] === "<" ? "heredoc" : "redirect";
  return { source, script: redirectText(r) };
}

/** Hand `feed` to the statements a compound command passes its stdin to. The
 *  text stays literal only when one statement takes it as is (`{ bash; }`); in
 *  anything else an earlier command may have read part of it, so it is DYNAMIC. */
function inherit(
  cmd: NonNullable<Stmt["cmd"]>,
  feed: Feed,
  into: Map<Stmt, Feed>
): void {
  const give = (stmts: readonly Stmt[], keep: boolean) => {
    const f: Feed = keep ? feed : { ...feed, script: DYNAMIC };
    for (const s of stmts) into.set(s, f);
  };
  switch (cmd.type) {
    case "Block":
    case "Subshell":
      give(cmd.stmts, cmd.stmts.length === 1);
      break;
    case "IfClause":
      for (let c: IfClause | null = cmd; c; c = c.else) {
        give(c.cond, false);
        give(c.then, false);
      }
      break;
    case "WhileClause":
      give(cmd.cond, false);
      give(cmd.do, false);
      break;
    case "ForClause":
      give(cmd.do, false);
      break;
    case "CaseClause":
      for (const item of cmd.items) give(item.stmts, false);
      break;
    case "TimeClause":
      if (cmd.stmt) give([cmd.stmt], true);
      break;
    case "CoprocClause":
      give([cmd.stmt], true);
      break;
  }
}

/** The text a here-string or here-document feeds, or DYNAMIC. */
function redirectText(r: Redirect): string | typeof DYNAMIC {
  if (r.op === "<<<") return wordToLit(r.word) ?? DYNAMIC;
  if (r.op !== "<<" && r.op !== "<<-") return DYNAMIC;
  if (r.hdoc === null) return DYNAMIC;
  let body = "";
  for (const p of r.hdoc.parts) {
    if (p.type !== "Lit") return DYNAMIC; // an expansion in the body
    body += p.value;
  }
  // An unquoted delimiter keeps backslash escapes live; do not guess at them.
  const quoted = r.word.parts.some((p) => p.type !== "Lit");
  if (!quoted && body.includes("\\")) return DYNAMIC;
  return r.op === "<<-" ? body.replace(/^\t+/gm, "") : body;
}

/** What a pipe's producer writes, when it is `echo`, `printf` or `cat <<EOF`
 *  with only literal words. Anything else is DYNAMIC. */
function producedText(original: CallExprNode, stmt: Stmt): string | typeof DYNAMIC {
  const call = expandBraces(original);
  const r = resolveFlags(call);
  if (!r) return DYNAMIC;
  const lits = call.args.slice(1).map((w) => wordToLit(w));
  if (lits.some((l) => l === null)) return DYNAMIC;
  const words = lits as string[];
  switch (basenameForLookup(r.cmd)) {
    case "cat": {
      const rd = stdinRedirect(stmt);
      return words.length === 0 && rd ? redirectText(rd) : DYNAMIC;
    }
    case "echo": {
      let i = 0;
      let newline = true;
      let escapes = false;
      for (; i < words.length && /^-[neE]+$/.test(words[i] ?? ""); i++) {
        const f = words[i] ?? "";
        if (f.includes("n")) newline = false;
        if (f.includes("e")) escapes = true;
        if (f.includes("E")) escapes = false;
      }
      const text = words.slice(i).join(" ");
      return (escapes ? unescapeAnsiC(text) : text) + (newline ? "\n" : "");
    }
    case "printf": {
      const [format] = words;
      return format === undefined || format.includes("%")
        ? DYNAMIC
        : unescapeAnsiC(format);
    }
    default:
      return DYNAMIC;
  }
}

/** Every shell in `ast` that reads its script from stdin.
 *
 *  Covers a pipe into the shell, `<<<`, `<<` / `<<-` and `<` on the shell.
 *  The shell may sit behind wrappers (`sudo bash`, `env sh`, `/bin/sh`); an
 *  `-s` shell with arguments counts, `bash x.sh` and `bash -c …` do not. A
 *  redirect on the shell beats the pipe, as in the shell. Results are in
 *  source order, nested commands included.
 *
 *  ```ts
 *  for (const s of findStdinScripts(ast)) {
 *    if (s.script === DYNAMIC) escalate(s.producer);   // curl u | bash
 *  }
 *  ``` */
export function findStdinScripts(ast: ShellNode, opts?: UnwrapOptions): StdinScript[] {
  const out: StdinScript[] = [];
  const add = (
    call: CallExprNode,
    source: StdinScript["source"],
    script: string | typeof DYNAMIC,
    producer?: CallExprNode
  ) => {
    const shell = stdinShell(call, opts);
    if (shell === undefined) return;
    out.push({ source, shellCall: call, shell, script, ...(producer && { producer }) });
  };
  // What each statement inherits on stdin from the compound or pipe around it.
  const fed = new Map<Stmt, Feed>();
  walk(ast, {
    Stmt(stmt) {
      const r = stdinRedirect(stmt);
      const feed = r ? feedOf(r) : fed.get(stmt);
      const cmd = stmt.cmd;
      if (!cmd) return;
      if (isPipe(cmd)) {
        if (feed) fed.set(cmd.x, feed);
        const producer = lastOf(cmd.x);
        const pcall = producer.cmd?.type === "CallExpr" ? producer.cmd : undefined;
        fed.set(cmd.y, {
          source: "pipe",
          script: pcall ? producedText(pcall, producer) : DYNAMIC,
          ...(pcall && { producer: pcall }),
        });
      } else if (cmd.type === "CoprocClause") {
        // Whatever the script writes to the coproc's descriptor reaches it.
        inherit(cmd, { source: "redirect", script: DYNAMIC }, fed);
      } else if (feed && cmd.type === "CallExpr") {
        add(cmd, feed.source, feed.script, feed.producer);
      } else if (feed) {
        inherit(cmd, feed, fed);
      }
    },
  });
  return out.sort((a, b) => a.shellCall.pos.offset - b.shellCall.pos.offset);
}

/** `findStdinScripts` plus `innerAst` for every literal script that parses,
 *  so a consumer runs `findCalls(s.innerAst)` on what the shell will execute.
 *  `parse` is threaded in, as in `unwrapCallParsed`, to avoid a cycle. */
export async function findStdinScriptsParsed(
  ast: ShellNode,
  parse: (src: string) => Promise<ShellFile>,
  opts?: UnwrapOptions
): Promise<StdinScript[]> {
  const found = findStdinScripts(ast, opts);
  for (const s of found) {
    if (s.script === DYNAMIC) continue;
    try {
      s.innerAst = await parse(s.script);
    } catch {
      // unparseable: leave innerAst unset, the script text is still reported
    }
  }
  return found;
}
