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
import { lookupWrapper, type WrapperSchema } from "./registry.js";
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
    return unwrapPositionalScript(resolved, call, schema);
  }

  // Standard flag-walker.
  const rawArgs = call.args.slice(1);
  let leadingRemaining = schema.leadingPositionals ?? 0;
  const lookupChars = schema.lookupFlagChars;
  let i = 0;
  while (i < rawArgs.length) {
    const arg = rawArgs[i];
    if (!arg) break;
    const lit = wordToLit(arg);
    if (lit === null) break; // dynamic — stop walking

    // env's split-string flag — extract the script string.
    const sf = scriptFlagAt(schema, lit, rawArgs, i);
    if (sf) return scriptResult(resolved, call, rawArgs, sf.script, sf.next);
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
    if (schema.longEq && lit.startsWith("--") && lit.includes("=")) {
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
      i = cluster.next;
      continue;
    }
    if (schema.flagsWithArg.has(lit)) {
      i += 2;
      continue;
    }
    if (lit.startsWith("-")) {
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

  if (i >= rawArgs.length) {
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
  if (schema.scriptFromRest) return restScript(resolved, call, rawArgs, i, schema);

  const innerArgs = rawArgs.slice(i);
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
  if (!innerResolved) {
    // Inner is dynamic (`sudo $cmd`). Wrapper detection preserved.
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
  schema: WrapperSchema
): UnwrappedCall {
  const take = schema.scriptFromRest === "first" ? 1 : rawArgs.length - from;
  const lits = rawArgs.slice(from, from + take).map((w) => wordToLit(w));
  const script = lits.some((l) => l === null) ? null : lits.join(" ");
  return scriptResult(resolved, call, rawArgs, script, from + take);
}

type ClusterScan =
  | { kind: "script"; script: string | null | undefined; next: number }
  | { kind: "skip"; next: number };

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
  for (let k = 1; k < lit.length; k++) {
    const ch = lit.charAt(k);
    const flag = `-${ch}`;
    const rest = lit.slice(k + 1);
    if (schema.commandFlag === flag) {
      const glued =
        rest !== "" && (schema.commandFlagGlued || !/^[A-Za-z]*$/.test(rest));
      if (glued) return { kind: "script", script: rest, next: i + 1 };
      const w = rawArgs[i + 1];
      return { kind: "script", script: w ? wordToLit(w) : undefined, next: i + 2 };
    }
    if (schema.gluedValueChars?.includes(ch)) return { kind: "skip", next: i + 1 };
    if (schema.flagsWithArg.has(flag)) {
      return { kind: "skip", next: rest === "" ? i + 2 : i + 1 };
    }
  }
  return undefined;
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
  call: CallExprNode,
  schema: WrapperSchema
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
  const script =
    schema.commandFromArgs === "concat" ? literals.join(" ") : (literals[0] ?? "");
  return {
    kind: "wrapped-script",
    wrapper: resolved.cmd,
    script,
    flags: resolved.flags,
    args: [],
    raw: call,
  };
}
