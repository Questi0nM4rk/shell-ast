// unwrapCall — sync entry point that turns a CallExpr into one of the
// four `UnwrappedCall` variants. The async variant `unwrapCallParsed`
// (in ./unwrap-async.ts) wraps this and additionally pre-parses the
// inner script for `wrapped-script` results.

import {
  basenameForLookup,
  DYNAMIC,
  expandBraces,
  type ResolvedArg,
  type ResolvedCall,
  type ResolveFlagsOptions,
  resolveFlags,
  wordSourceText,
  wordToLit,
} from "../flags.js";
import type { CallExprNode, Word } from "../types.js";
import { shellQuote, splitEnvString } from "./env-split.js";
import {
  lookupOpaqueArgs,
  lookupWrapper,
  type OpaqueArgs,
  type WrapperSchema,
} from "./registry.js";
import type { UnwrappedCall } from "./types.js";

/** Readonly wrapper input exposed to a per-call custom resolver. `args`
 *  contains every word after the command in source order; dynamic words
 *  remain the `DYNAMIC` sentinel. */
export interface CustomWrapperResolverInput {
  readonly cmd: string;
  readonly args: readonly ResolvedArg[];
  readonly raw: CallExprNode;
}

/** Identifies the inner command in `CustomWrapperResolverInput.args`.
 *  The index is zero-based and points at the first inner command word. */
export interface CustomWrapperResolution {
  readonly innerArgIndex: number;
}

/** Consumer-owned wrapper matcher. Returning `undefined` means the call is
 *  not a custom wrapper. */
export type CustomWrapperResolver = (
  input: Readonly<CustomWrapperResolverInput>
) => CustomWrapperResolution | undefined;

/** Per-call unwrap configuration. Custom resolution never mutates or replaces
 *  the built-in wrapper registry; built-in schemas always take precedence. */
export interface UnwrapOptions extends ResolveFlagsOptions {
  readonly wrapperResolver?: CustomWrapperResolver;
}

/** A `NAME=value` token (env's temp-env assignment prefix). Bash
 *  identifier rules: leading letter/underscore, then word chars, `=`. */
function isAssignment(lit: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(lit);
}

/** True when a word is one of the options whose value is code in a language we
 *  do not parse (`vim -c '!cmd'`, `gdb -ex 'shell cmd'`). */
function runsOpaqueCode(call: CallExprNode, opaque: OpaqueArgs): boolean {
  const words = call.args.slice(1);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const lit = word ? wordToLit(word) : null;
    if (lit === null) continue;
    if (lit === "--") return false;
    if (opaque.flags.has(lit) || opaque.flags.has(lit.split("=")[0] ?? lit))
      return true;
    if (opaque.plus && lit.length > 1 && lit.startsWith("+")) return true;
    if (opaque.clusters && /^-[A-Za-z0-9]+$/.test(lit)) {
      for (const ch of lit.slice(1)) {
        if (opaque.clusters.stop.includes(ch)) break;
        if (opaque.clusters.letters.includes(ch)) return true;
      }
    }
    if (
      opaque.programPattern &&
      !lit.startsWith("-") &&
      opaque.programPattern.test(lit)
    )
      return true;
    const code = opaque.optionCode;
    if (code) {
      const flag = [...code.flags].find((f) => lit === f || lit.startsWith(f));
      if (flag) {
        const next = words[i + 1];
        const value =
          lit === flag ? (next ? wordToLit(next) : undefined) : lit.slice(flag.length);
        if (value === null || (value !== undefined && code.pattern.test(value)))
          return true;
      }
    }
  }
  return false;
}

/** The source text `unwrapDeepParsed` parses for a `wrapped-script` layer:
 *  its `script`. A consumer that judges a layer reads this same text. */
export function scriptToParse(
  u: Extract<UnwrappedCall, { kind: "wrapped-script" }>
): string {
  return u.script;
}

/** Unwrap a CallExpr. Sync; never parses the inner script for
 *  `wrapped-script` results. Use `unwrapCallParsed` if you need
 *  `innerAst`.
 *
 *  Returns null only for truly malformed input (CallExpr with no args
 *  at all — pure assignment-only stmts). All other shapes resolve to
 *  one of the four discriminator kinds. A command name that is not a
 *  literal (`$X -c "…"`, `$(echo rm) -rf /`) is `wrapped-opaque` with
 *  reason `dynamic-command` and the name's source text as `wrapper`. */
export function unwrapCall(
  original: CallExprNode,
  opts?: UnwrapOptions
): UnwrappedCall | null {
  const call = expandBraces(original);
  const resolved = resolveFlags(call, opts);
  if (!resolved) {
    const [first, ...rest] = call.args;
    if (!first) return null;
    return {
      kind: "wrapped-opaque",
      wrapper: wordSourceText(first),
      reason: "dynamic-command",
      flags: [],
      args: rest.map((w) => wordToLit(w) ?? DYNAMIC),
      raw: call,
    };
  }

  const opaque = lookupOpaqueArgs(basenameForLookup(resolved.cmd));
  if (opaque && runsOpaqueCode(call, opaque)) {
    return {
      kind: "wrapped-opaque",
      wrapper: resolved.cmd,
      reason: "dynamic-script",
      flags: resolved.flags,
      args: resolved.args,
      raw: call,
    };
  }

  const schema = lookupWrapper(basenameForLookup(resolved.cmd));
  if (!schema) {
    const resolution = opts?.wrapperResolver?.({
      cmd: resolved.cmd,
      args: call.args.slice(1).map((arg) => wordToLit(arg) ?? DYNAMIC),
      raw: call,
    });
    if (resolution) return unwrapCustom(resolved, call, resolution, opts);
    return plain(resolved);
  }

  // commandFromArgs wrappers (eval) — script is positional, not -c flagged.
  if (schema.commandFromArgs) {
    return unwrapPositionalScript(resolved, call);
  }

  // Standard flag-walker.
  const rawArgs = call.args.slice(1);
  let leadingRemaining = schema.leadingPositionals ?? 0;
  let shellMode = false;
  let subcommandSeen = false;
  const lookupChars = schema.lookupFlagChars;
  let i = 0;
  while (i < rawArgs.length) {
    const arg = rawArgs[i];
    if (!arg) break;
    const lit = wordToLit(arg);
    if (lit === null) break; // dynamic — stop walking

    // env's split-string flag — extract the script string.
    const sf = scriptFlagAt(schema, lit, rawArgs, i);
    // env splits the string into words itself and runs no shell, then reads
    // those words and the ones after STR as its own arguments again (`env -S
    // '-i A=1 cmd' arg`). So the script is an `env` call of exactly those
    // words, each quoted: `;` and `>` in STR stay arguments. A string env
    // rejects has no words and is opaque.
    if (sf) {
      const words = typeof sf.script === "string" ? splitEnvString(sf.script) : null;
      if (words === null) {
        return scriptResult(
          resolved,
          call,
          rawArgs,
          sf.script === undefined ? undefined : null,
          sf.next
        );
      }
      const after = rawArgs.slice(sf.next).map((w) => {
        const lit = wordToLit(w);
        return lit === null ? '"$_"' : shellQuote(lit);
      });
      // env's own options before the string still hold (`env -0 -S 'cmd'` is
      // an error, `env -iS` clears the environment), so they stay in the call.
      const before = rawArgs.slice(0, i).map((w) => shellQuote(wordToLit(w) ?? ""));
      const cluster = /^-([i0v]+)S/.exec(lit);
      if (cluster) before.push(`-${cluster[1]}`);
      const script = ["env", ...before, ...words, ...after].join(" ");
      return scriptResult(resolved, call, rawArgs, script, rawArgs.length);
    }
    // Lookup flag (`command -v rm`): nothing executes, so nothing is wrapped.
    if (
      (lookupChars &&
        /^-[A-Za-z0-9]+$/.test(lit) &&
        [...lit.slice(1)].some((ch) => lookupChars.includes(ch))) ||
      schema.lookupFlags?.has(lit.split("=")[0] ?? lit)
    ) {
      return plain(resolved);
    }
    // Long script flag (`flock --command SCRIPT`, `--command=SCRIPT`).
    const long = schema.commandLongFlag;
    if (long && lit === long) {
      const w = rawArgs[i + 1];
      return scriptResult(resolved, call, rawArgs, w ? wordToLit(w) : undefined, i + 2);
    }
    if (long && lit.startsWith(`${long}=`)) {
      return scriptResult(resolved, call, rawArgs, lit.slice(long.length + 1), i + 1);
    }
    if (schema.shellFlags?.has(lit) && lit.startsWith("--")) {
      shellMode = true;
      i++;
      continue;
    }
    if (schema.longEq && lit.startsWith("--") && lit.includes("=")) {
      if (schema.userFlags?.has(lit.slice(0, lit.indexOf("=")))) leadingRemaining = 0;
      i++;
      continue;
    }
    // Short cluster (`-lc SCRIPT`, `-Eu root`, `-c"SCRIPT"`): -c carries the
    // script, a value-taking letter consumes its value.
    const cluster = scanShortCluster(schema, lit, rawArgs, i);
    if (cluster?.kind === "script") {
      return scriptResult(resolved, call, rawArgs, cluster.script, cluster.next);
    }
    if (cluster) {
      if (cluster.shell) shellMode = true;
      if (cluster.user) leadingRemaining = 0;
      i = cluster.next;
      continue;
    }
    if (schema.flagsWithArg.has(lit)) {
      if (schema.userFlags?.has(lit)) leadingRemaining = 0;
      i += 2;
      continue;
    }
    if (lit.startsWith("-") || (schema.plusFlags && /^\+[A-Za-z]+$/.test(lit))) {
      i++;
      continue;
    }
    // `npm exec`, `pnpm dlx`: the subcommand that runs a program is skipped;
    // any other (`npm install`) runs nothing.
    if (schema.subcommands && !subcommandSeen) {
      if (!schema.subcommands.has(lit)) return plain(resolved);
      subcommandSeen = true;
      i++;
      continue;
    }
    // Leading positional(s): su/gosu user, timeout duration. Skip them.
    if (leadingRemaining > 0 && (!schema.leadingNumeric || /^[0-9]+$/.test(lit))) {
      leadingRemaining--;
      i++;
      continue;
    }
    // env-style NAME=value assignment prefix — skip to the real command.
    if (schema.assignmentPrefix && isAssignment(lit)) {
      i++;
      continue;
    }
    break; // inner command
  }

  if (i >= rawArgs.length || (schema.subcommands && !subcommandSeen)) {
    // Wrapper-named but no inner command found. Not really wrapping.
    return {
      kind: "plain",
      cmd: resolved.cmd,
      flags: resolved.flags,
      args: resolved.args,
      flagValues: resolved.flagValues,
      raw: resolved.raw,
    };
  }

  // `watch`, `sg`: the rest is a script for sh, not a command.
  // `watch -x CMD ARGS` runs the words as an argv, so they are a command.
  const argvFlags = schema.argvFlags;
  const argvMode =
    argvFlags !== undefined &&
    rawArgs.slice(0, i).some((w) => {
      const own = wordToLit(w);
      if (own === null) return false;
      if (argvFlags.has(own)) return true;
      if (!/^-[^-]/.test(own)) return false;
      // A short cluster (`-xn1`): its letters up to one that takes a value.
      for (const ch of own.slice(1)) {
        if (argvFlags.has(`-${ch}`)) return true;
        if (schema.flagsWithArg.has(`-${ch}`)) return false;
      }
      return false;
    });
  if ((schema.scriptFromRest && !argvMode) || shellMode) {
    return restScript(resolved, call, rawArgs, i, schema.scriptFromRest ?? "concat");
  }

  const innerArgs = schema.replaceString
    ? fillReplacement(
        rawArgs.slice(i),
        replacementOf(rawArgs.slice(0, i), schema.flagsWithArg)
      )
    : rawArgs.slice(i);
  const firstInner = innerArgs[0];
  const lastInner = innerArgs[innerArgs.length - 1];
  if (!firstInner || !lastInner) return null;
  const syntheticCall: CallExprNode = {
    type: "CallExpr",
    assigns: [],
    args: innerArgs,
    pos: firstInner.pos,
    end: lastInner.end,
  };
  const innerResolved = resolveFlags(syntheticCall, opts);
  // `bash /dev/fd/3 3<<< '…'`: the script is whatever the shell holds on fd 3.
  const fdScript =
    innerResolved !== null &&
    /^\/(?:dev|proc\/self)\/fd\/[1-9]\d*$/.test(innerResolved.cmd);
  // zsh `repeat 3 { rm x }`, `repeat 3 ! rm x`: the words are a block or a
  // negated pipeline that bash syntax cannot show, so `{` and `!` are never
  // reported as the command that runs.
  const block =
    schema.shellBody === true &&
    (innerResolved?.cmd === "{" || innerResolved?.cmd === "!");
  if (!innerResolved || fdScript || block) {
    // Inner is dynamic (`sudo $cmd`). Wrapper detection preserved.
    return {
      kind: "wrapped-opaque",
      wrapper: resolved.cmd,
      reason: fdScript || block ? "dynamic-script" : "dynamic-command",
      flags: resolved.flags,
      args: resolved.args,
      raw: call,
    };
  }
  return {
    kind: "wrapped",
    wrapper: resolved.cmd,
    cmd: innerResolved.cmd,
    flags: innerResolved.flags,
    args: innerResolved.args,
    flagValues: innerResolved.flagValues,
    innerRaw: syntheticCall,
    raw: call,
  };
}

/** The replacement string xargs's own options name (`-I{}`, `-I %`, `-i`,
 *  `--replace=X`), or undefined. The last one wins, as in xargs. */
function replacementOf(
  own: readonly Word[],
  flagsWithArg: ReadonlySet<string>
): string | undefined {
  let found: string | undefined;
  for (let k = 0; k < own.length; k++) {
    const lit = own[k] ? wordToLit(own[k] as Word) : null;
    if (lit === null) continue;
    // `--arg-file -i`: the next word is this option's value, not an option.
    if (lit.startsWith("--") && flagsWithArg.has(lit)) k++;
    else if (lit === "--replace") found = "{}";
    else if (lit.startsWith("--replace=")) found = lit.slice("--replace=".length);
    else if (/^-[^-]/.test(lit)) {
      for (let c = 1; c < lit.length; c++) {
        const ch = lit.charAt(c);
        const rest = lit.slice(c + 1);
        if (ch === "I" || ch === "J") {
          const next = own[k + 1];
          found =
            rest !== "" ? rest : next ? (wordToLit(next) ?? undefined) : undefined;
          if (rest === "") k++;
          break;
        }
        if (ch === "i") {
          found = rest === "" ? "{}" : rest;
          break;
        }
        if ("adELnPsRSel".includes(ch)) {
          if (rest === "" && "adELnPsRS".includes(ch)) k++;
          break;
        }
      }
    }
  }
  return found === "" ? undefined : found;
}

/** xargs fills the replacement string in from stdin, so an inner word holding
 *  it is not a literal. Replaced only when it sits where it can run: in the
 *  command name, or in the words of an inner wrapper (`sh -c '{}'`, `sudo …`).
 *  A plain command keeps `{}` as a literal arg (`xargs -I{} rm {}`).
 *  `find -exec` fills `{}` the same way. */
export function fillReplacement(
  inner: readonly Word[],
  repl: string | undefined
): Word[] {
  if (repl === undefined) return [...inner];
  const holds = (w: Word) => wordToLit(w)?.includes(repl) === true;
  const head = inner[0];
  const headLit = head ? wordToLit(head) : null;
  const wrapper =
    headLit !== null && lookupWrapper(basenameForLookup(headLit)) !== undefined;
  return inner.map((w, idx) =>
    holds(w) && (idx === 0 || wrapper) ? dynamicWord(w) : w
  );
}

/** A word that resolves as DYNAMIC, in the place of `w`. */
function dynamicWord(w: Word): Word {
  return {
    type: "Word",
    pos: w.pos,
    end: w.end,
    parts: [
      {
        type: "CmdSubst",
        stmts: [],
        last: [],
        backquotes: false,
        tempFile: false,
        replyVar: false,
        pos: w.pos,
        end: w.end,
      },
    ],
  };
}

/** Build the result for a script-carrying flag. `script` is the string, null
 *  when dynamic, undefined when the flag has no value; `next` is the index of
 *  the first argument after the script. */
function scriptResult(
  resolved: ResolvedCall,
  call: CallExprNode,
  rawArgs: readonly Word[],
  script: string | null | undefined,
  next: number
): UnwrappedCall {
  if (script === null || script === undefined) {
    return {
      kind: "wrapped-opaque",
      wrapper: resolved.cmd,
      reason: script === undefined ? "missing-script" : "dynamic-script",
      flags: resolved.flags,
      args: resolved.args,
      raw: call,
    };
  }
  const trailingArgs: ResolvedArg[] = [];
  for (const w of rawArgs.slice(next)) {
    const t = wordToLit(w);
    trailingArgs.push(t === null ? DYNAMIC : t);
  }
  return {
    kind: "wrapped-script",
    wrapper: resolved.cmd,
    script,
    flags: resolved.flags,
    args: trailingArgs,
    raw: call,
  };
}

/** The words from `from` on are a shell script: all of them joined by spaces
 *  ("concat"), or just the first ("first"). A dynamic word makes it opaque. */
function restScript(
  resolved: ResolvedCall,
  call: CallExprNode,
  rawArgs: readonly Word[],
  from: number,
  mode: "concat" | "first"
): UnwrappedCall {
  const take = mode === "first" ? 1 : rawArgs.length - from;
  const lits = rawArgs.slice(from, from + take).map((w) => wordToLit(w));
  const script = lits.some((l) => l === null) ? null : lits.join(" ");
  return scriptResult(resolved, call, rawArgs, script, from + take);
}

type ClusterScan =
  | { kind: "script"; script: string | null | undefined; next: number }
  | { kind: "skip"; next: number; shell?: true; user?: true };

/** Walk a short-flag word letter by letter, the way getopt does. `-c` ends
 *  the scan with a script: the next word, or the rest of this word when it is
 *  not just more flag letters (`-c"rm -rf /"`; for `su`/`runuser`, whose -c
 *  takes an attached value, any rest). A value-taking letter consumes the rest
 *  of the word, or the next word when nothing follows it (`-Eu root`).
 *  Undefined when no letter takes a value, so the caller treats it as a bare
 *  flag cluster. */
function scanShortCluster(
  schema: WrapperSchema,
  lit: string,
  rawArgs: readonly Word[],
  i: number
): ClusterScan | undefined {
  if (!/^-[^-]/.test(lit)) return undefined;
  let shell = false;
  for (let k = 1; k < lit.length; k++) {
    const ch = lit.charAt(k);
    const flag = `-${ch}`;
    const rest = lit.slice(k + 1);
    if (schema.commandFlag === flag) {
      const glued =
        rest !== "" && (schema.commandFlagGlued || !/^[A-Za-z]*$/.test(rest));
      if (glued) return { kind: "script", script: rest, next: i + 1 };
      let at = i + 1;
      // After a shell's -c, a lone `--` ends the options: the script follows.
      if (
        !schema.commandFlagGlued &&
        rawArgs[at] &&
        wordToLit(rawArgs[at] as Word) === "--"
      ) {
        at++;
      }
      const w = rawArgs[at];
      return { kind: "script", script: w ? wordToLit(w) : undefined, next: at + 1 };
    }
    if (schema.shellFlags?.has(flag)) shell = true;
    const user = schema.userFlags?.has(flag) ? ({ user: true } as const) : {};
    if (schema.gluedValueChars?.includes(ch)) {
      return { kind: "skip", next: i + 1, ...(shell && { shell: true as const }) };
    }
    if (schema.flagsWithArg.has(flag)) {
      return {
        kind: "skip",
        next: rest === "" ? i + 2 : i + 1,
        ...(shell && { shell: true as const }),
        ...user,
      };
    }
  }
  return shell ? { kind: "skip", next: i + 1, shell: true } : undefined;
}

/** Match env's script-carrying flag at rawArgs[i]: `-S STR`, `-iS STR`, `-STR`, `--split-string STR`, `--split-string=STR`.
 *  `script` is the string, null when dynamic, undefined when the flag has no
 *  value; `next` is the index of the first argument after the script. */
function scriptFlagAt(
  schema: WrapperSchema,
  lit: string,
  rawArgs: readonly Word[],
  i: number
): { script: string | null | undefined; next: number } | undefined {
  const valueAfter = () => {
    const w = rawArgs[i + 1];
    return { script: w ? wordToLit(w) : undefined, next: i + 2 };
  };
  if (!schema.splitString) return undefined;
  if (lit === "--split-string" || /^-[i0v]*S$/.test(lit)) return valueAfter();
  if (lit.startsWith("--split-string=")) {
    return { script: lit.slice("--split-string=".length), next: i + 1 };
  }
  const glued = /^-[i0v]*S(.+)$/s.exec(lit);
  if (glued) return { script: glued[1], next: i + 1 };
  return undefined;
}

function plain(resolved: ResolvedCall): UnwrappedCall {
  return {
    kind: "plain",
    cmd: resolved.cmd,
    flags: resolved.flags,
    args: resolved.args,
    flagValues: resolved.flagValues,
    raw: resolved.raw,
  };
}

function unwrapCustom(
  resolved: ResolvedCall,
  call: CallExprNode,
  resolution: CustomWrapperResolution,
  opts?: UnwrapOptions
): UnwrappedCall {
  const { innerArgIndex } = resolution;
  const rawArgs = call.args.slice(1);
  if (
    !Number.isInteger(innerArgIndex) ||
    innerArgIndex < 0 ||
    innerArgIndex > rawArgs.length
  ) {
    throw new RangeError(
      `wrapperResolver innerArgIndex must identify an argument (cmd: ${resolved.cmd}, innerArgIndex: ${innerArgIndex}, args: ${rawArgs.length})`
    );
  }
  // Prefix matched but nothing follows it (`mise x --`). Same as a built-in
  // wrapper with no inner command: not really wrapping.
  if (innerArgIndex === rawArgs.length) return plain(resolved);

  const innerArgs = rawArgs.slice(innerArgIndex);
  const firstInner = innerArgs[0];
  const lastInner = innerArgs[innerArgs.length - 1];
  if (!firstInner || !lastInner) {
    throw new RangeError("wrapperResolver innerArgIndex must identify an argument");
  }
  const syntheticCall: CallExprNode = {
    type: "CallExpr",
    assigns: [],
    args: innerArgs,
    pos: firstInner.pos,
    end: lastInner.end,
  };
  const innerResolved = resolveFlags(syntheticCall, opts);
  if (!innerResolved) {
    return {
      kind: "wrapped-opaque",
      wrapper: resolved.cmd,
      reason: "dynamic-command",
      flags: resolved.flags,
      args: resolved.args,
      raw: call,
    };
  }
  return {
    kind: "wrapped",
    wrapper: resolved.cmd,
    cmd: innerResolved.cmd,
    flags: innerResolved.flags,
    args: innerResolved.args,
    flagValues: innerResolved.flagValues,
    innerRaw: syntheticCall,
    raw: call,
  };
}

/** Internal: handle eval-style positional-script wrappers. */
function unwrapPositionalScript(
  resolved: ResolvedCall,
  call: CallExprNode
): UnwrappedCall {
  const positional = call.args.slice(1);
  if (positional.length === 0) {
    // Bare `eval` — no-op invocation; surface as plain.
    return {
      kind: "plain",
      cmd: resolved.cmd,
      flags: resolved.flags,
      args: resolved.args,
      flagValues: resolved.flagValues,
      raw: resolved.raw,
    };
  }
  const literals: string[] = [];
  for (const w of positional) {
    const lit = wordToLit(w);
    if (lit === null) {
      return {
        kind: "wrapped-opaque",
        wrapper: resolved.cmd,
        reason: "dynamic-script",
        flags: resolved.flags,
        args: resolved.args,
        raw: call,
      };
    }
    literals.push(lit);
  }
  return {
    kind: "wrapped-script",
    wrapper: resolved.cmd,
    script: literals.join(" "),
    flags: resolved.flags,
    args: [],
    raw: call,
  };
}
