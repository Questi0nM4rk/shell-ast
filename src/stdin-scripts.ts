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
  ProcSubst,
  Redirect,
  ShellFile,
  ShellNode,
  Stmt,
  Word,
} from "./types.js";
import { walk } from "./walk.js";
import { lookupWrapper, type WrapperSchema } from "./wrappers/registry.js";
import type { UnwrapOptions } from "./wrappers/unwrap.js";
import { unwrapDeep } from "./wrappers/unwrap-deep.js";
import { unwrapDeepParsed } from "./wrappers/unwrap-deep-async.js";

/** A shell that reads its script from stdin. */
export interface StdinScript {
  /** How the script reaches stdin: a pipe, `<<<`, `<<` / `<<-`, or any other
   *  stdin redirect (`bash < script.sh`; always DYNAMIC). `redirect` is also
   *  what a process substitution (`echo x > >(sh)`) and `exec 0<<< x` report. */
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

// `bash /dev/stdin` and `source /dev/stdin` run what arrives on stdin.
const STDIN_FILES = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);
// Commands that read a job script from stdin, and the letters of the options
// that give it another source or run nothing (`at -f FILE`, `at -l`).
const STDIN_RUNNERS: Readonly<Record<string, string>> = {
  at: "flrdcV",
  batch: "flrdcV",
};

// `make -f -` runs the recipes of a makefile read from stdin.
const MAKES = new Set(["make"]);

function makeReadsStdin(call: CallExprNode): boolean {
  const r = resolveFlags(call);
  const files = [
    ...(r?.flagValues["-f"] ?? []),
    ...(r?.flagValues["--file"] ?? []),
    ...(r?.flagValues["--makefile"] ?? []),
  ];
  return files.some((f) => f === "-" || (f !== DYNAMIC && STDIN_FILES.has(f)));
}

/** True when a flag word of `schema` (`sudo -s`, `-i`, `--shell`, in a cluster
 *  or not) is among the arguments of `call`. */
function hasShellFlag(call: CallExprNode, schema: WrapperSchema): boolean {
  const flags = schema.shellFlags;
  if (!flags) return false;
  return call.args.slice(1).some((w) => {
    const lit = wordToLit(w);
    if (lit === null) return false;
    if (flags.has(lit)) return true;
    return /^-[^-]/.test(lit) && [...lit.slice(1)].some((ch) => flags.has(`-${ch}`));
  });
}

/** True when `call` has a short flag cluster with one of `letters`. */
function hasShortFlag(call: CallExprNode, letters: string): boolean {
  return call.args.slice(1).some((w) => {
    const lit = wordToLit(w);
    return (
      lit !== null &&
      /^-[^-]/.test(lit) &&
      [...lit.slice(1)].some((c) => letters.includes(c))
    );
  });
}

/** The shell name when `call` runs a shell that reads stdin: through any
 *  wrappers, and with no script file (`bash x.sh`), no `-c`, unless `-s`. */
function stdinShell(call: CallExprNode, opts?: UnwrapOptions): string | undefined {
  for (const u of unwrapDeep(call, opts)) {
    if (u.kind !== "plain" && u.kind !== "wrapped") return undefined;
    const name = basenameForLookup(u.kind === "plain" ? u.cmd : u.wrapper);
    if (u.kind === "plain" && MAKES.has(name)) {
      return makeReadsStdin(u.raw) ? name : undefined;
    }
    const schema = lookupWrapper(name);
    if (schema?.scriptFile) {
      const file = u.raw.args[1];
      const lit = file ? wordToLit(file) : null;
      return lit !== null && STDIN_FILES.has(lit) ? name : undefined;
    }
    // `sudo -s` with no command is a root shell: it was left `plain`.
    if (u.kind === "plain" && schema && hasShellFlag(u.raw, schema)) return name;
    const runner = Object.hasOwn(STDIN_RUNNERS, name) ? STDIN_RUNNERS[name] : undefined;
    if (u.kind === "plain" && runner !== undefined) {
      return hasShortFlag(u.raw, runner) ? undefined : name;
    }
    if (!schema?.stdinShell) continue;
    return readsStdin(u.raw, schema) ? name : undefined;
  }
  return undefined;
}

/** A shell reads stdin when it has no positional argument, or `-s` came first,
 *  or the script file is `/dev/stdin`. */
function readsStdin(shell: CallExprNode, schema: WrapperSchema): boolean {
  let dashS = false;
  const args = shell.args.slice(1);
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const lit = word ? wordToLit(word) : null;
    if (lit === null) return dashS; // a dynamic word may be a script file
    if (lit === "--") return dashS || i + 1 >= args.length || isStdinFile(args[i + 1]);
    if (schema.flagsWithArg.has(lit)) {
      i++;
      continue;
    }
    if (/^-[^-]/.test(lit)) {
      if (lit.includes("s")) dashS = true;
      continue;
    }
    if (lit.startsWith("-")) continue; // --norc, a bare `-`
    return dashS || isStdinFile(word); // a script file, or arguments after -s
  }
  return true;
}

function isStdinFile(w: Word | undefined): boolean {
  const lit = w ? wordToLit(w) : null;
  return lit !== null && STDIN_FILES.has(lit);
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
    case "BinaryCmd":
      give([cmd.x, cmd.y], false); // `a && b`, `a || b`: an earlier one may read it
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
  return collect(ast, opts);
}

/** A call that had stdin fed to it, and what the feed is. */
interface FedCall {
  call: CallExprNode;
  feed: Feed;
}

/** `findStdinScripts` for `ast`. `inherited` is a feed the whole file receives
 *  (the script of `bash -c`), and `fedCalls` collects every call a feed reached. */
function collect(
  ast: ShellNode,
  opts?: UnwrapOptions,
  inherited?: Feed,
  fedCalls?: FedCall[]
): StdinScript[] {
  const out: StdinScript[] = [];
  const seen = new Set<string>();
  const add = (
    call: CallExprNode,
    source: StdinScript["source"],
    script: string | typeof DYNAMIC,
    producer?: CallExprNode
  ) => {
    fedCalls?.push({ call, feed: { source, script, ...(producer && { producer }) } });
    const shell = stdinShell(call, opts);
    if (shell === undefined) return;
    // A function body is scanned once per call that feeds it, and once bare.
    const key = JSON.stringify([
      call.pos.offset,
      source,
      script === DYNAMIC ? null : script,
    ]);
    if (seen.has(key)) return;
    seen.add(key);
    // A makefile is not shell: its text is never the script `make` runs.
    const text = MAKES.has(shell) ? DYNAMIC : script;
    out.push({
      source,
      shellCall: call,
      shell,
      script: text,
      ...(producer && { producer }),
    });
  };
  // Functions by name: a pipe or redirect into `f` reaches the body's stdin.
  const funcs = new Map<string, Stmt>();
  walk(ast, {
    FuncDecl(d) {
      funcs.set(d.name.value, d.body);
    },
  });
  const active = new Set<string>();
  // `exec 0<<< x` or `exec < f` sets stdin for every later command.
  let execFeed: Feed | undefined;

  const scan = (root: ShellNode, rootFeed?: Feed) => {
    // What each statement inherits on stdin from the compound or pipe around it.
    const fed = new Map<Stmt, Feed>();
    if (rootFeed && root.type === "Stmt") fed.set(root, rootFeed);
    // A script's statements share its stdin: the text stays literal only for
    // the one statement of a one-statement script.
    if (rootFeed && root.type === "File") {
      const f: Feed =
        root.stmts.length === 1 ? rootFeed : { ...rootFeed, script: DYNAMIC };
      for (const stmt of root.stmts) fed.set(stmt, f);
    }
    walk(root, {
      Stmt(stmt) {
        const r = stdinRedirect(stmt);
        const feed = r ? feedOf(r) : (fed.get(stmt) ?? execFeed);
        const cmd = stmt.cmd;
        outputSubstitutions(stmt, feed, fed);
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
        } else if (cmd.type === "CallExpr" && r && isBareExec(cmd)) {
          // The descriptor is closed with `exec 0<&-`, otherwise it is fed from now on.
          const closes = r.op === "<&" && wordToLit(r.word) === "-";
          execFeed = closes ? undefined : { ...feedOf(r), script: DYNAMIC };
        } else if (feed && cmd.type === "CallExpr") {
          add(cmd, feed.source, feed.script, feed.producer);
          const name = cmd.args[0] ? wordToLit(cmd.args[0]) : null;
          const body = name === null ? undefined : funcs.get(name);
          if (name !== null && body && !active.has(name)) {
            active.add(name);
            scan(body, feed);
            active.delete(name);
          }
        } else if (feed) {
          inherit(cmd, feed, fed);
        }
      },
    });
  };

  /** `cmd > >(sh)` and `echo x | tee >(sh)`: what is written to an output
   *  process substitution is the stdin of the statements inside it. */
  const outputSubstitutions = (
    stmt: Stmt,
    feed: Feed | undefined,
    fed: Map<Stmt, Feed>
  ) => {
    const give = (w: Word, f: Feed) => {
      for (const p of w.parts) {
        if (p.type !== "ProcSubst" || p.op !== ">(") continue;
        const one = (p as ProcSubst).stmts.length === 1;
        for (const s of p.stmts) fed.set(s, one ? f : { ...f, script: DYNAMIC });
      }
    };
    const call = stmt.cmd?.type === "CallExpr" ? stmt.cmd : undefined;
    for (const r of stmt.redirs) {
      if (![">", ">>", ">|", "&>", "&>>"].includes(r.op)) continue;
      const stdout = r.n === null || r.n.value === "1";
      const text = stdout && call ? producedText(call, stmt) : DYNAMIC;
      give(r.word, {
        source: "redirect",
        script: r.op.startsWith("&") ? DYNAMIC : text,
        ...(stdout && call && { producer: call }),
      });
    }
    // `tee` writes what it reads to each file argument.
    const name = call?.args[0] ? basenameForLookup(wordToLit(call.args[0]) ?? "") : "";
    if (call && name === "tee") {
      for (const w of call.args.slice(1)) {
        give(w, feed ?? { source: "redirect", script: DYNAMIC });
      }
    }
  };

  scan(ast, inherited);
  return out.sort((a, b) => a.shellCall.pos.offset - b.shellCall.pos.offset);
}

/** `exec` with redirects and no command: it changes this shell's descriptors. */
function isBareExec(call: CallExprNode): boolean {
  const first = call.args[0];
  return (
    call.args.length === 1 &&
    first !== undefined &&
    basenameForLookup(wordToLit(first) ?? "") === "exec"
  );
}

/** `findStdinScripts` plus `innerAst` for every literal script that parses,
 *  so a consumer runs `findCalls(s.innerAst)` on what the shell will execute.
 *  `parse` is threaded in, as in `unwrapCallParsed`, to avoid a cycle.
 *
 *  Also follows stdin into a script a fed call runs: `bash -c 'sh' <<< x`,
 *  `echo x | env -S 'sh -s'`, `echo x | bash -c 'exec sh'` report the inner `sh`
 *  (the sync `findStdinScripts` cannot, it does not parse). Those entries come
 *  after the ones of `ast`, and their `shellCall` belongs to the script's own
 *  AST, not to `ast`. */
export async function findStdinScriptsParsed(
  ast: ShellNode,
  parse: (src: string) => Promise<ShellFile>,
  opts?: UnwrapOptions
): Promise<StdinScript[]> {
  const fedCalls: FedCall[] = [];
  const found = collect(ast, opts, undefined, fedCalls);
  // `fedCalls` grows as inner scripts are scanned; the cap stops a runaway chain.
  for (let k = 0; k < fedCalls.length && k < MAX_FED_CALLS; k++) {
    const { call, feed } = fedCalls[k] as FedCall;
    const layer = (await unwrapDeepParsed(call, parse, opts)).find(
      (u) => u.kind === "wrapped-script"
    );
    if (layer?.kind === "wrapped-script" && layer.innerAst) {
      found.push(...collect(layer.innerAst, opts, feed, fedCalls));
    }
  }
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

const MAX_FED_CALLS = 1000;
