// Wrapper schema + recognized-wrapper table.
//
// A wrapper is a command that *transparently invokes another command* —
// privilege escalators (sudo, doas, pkexec), shell invocations (bash -c),
// and execution primitives (eval, exec). The schema describes how to
// walk past the wrapper's own flags / positional vocabulary to reach
// the inner command.
//
// Extending: add a new entry to WRAPPERS keyed on the command name.
// Fields are documented inline on WrapperSchema.

/** Per-wrapper parsing schema consumed by `unwrapCall`. */
export interface WrapperSchema {
  /** Flags that consume the next positional arg as their value
   *  (`sudo -u root cmd`, `sudo --user root cmd`). Include both short
   *  and space-form long variants. */
  flagsWithArg: ReadonlySet<string>;
  /** When true, --foo=value is also accepted (single token, no extra arg). */
  longEq: boolean;
  /** When set, this flag's value is itself a shell command string
   *  (`bash -c "..."`). */
  commandFlag?: string;
  /** When true, `commandFlag` takes its value attached (`su -crm`), so any
   *  text after the letter is the script. Shells treat -c as a boolean, so
   *  letters after it (`bash -ce SCRIPT`) are more flags. */
  commandFlagGlued?: boolean;
  /** Short-flag letters whose value is only ever glued (`xargs -ifoo`): the
   *  rest of the word is the value and the next word is never consumed. */
  gluedValueChars?: string;
  /** Number of leading positionals to skip before the inner command —
   *  the username for `su USER -c …` / `gosu USER cmd`, the duration
   *  for `timeout DURATION cmd`. Default 0. */
  leadingPositionals?: number;
  /** Some shells take their script via positional args, not a flag:
   *    "concat" — `eval "rm" "-rf" "/"` joins args[1:] with spaces
   *    "first"  — (reserved for future shapes; not currently used)
   *  When set, the wrapper produces a "wrapped-script" variant whose
   *  script field is built from positional args after the wrapper's
   *  own flags are consumed. */
  commandFromArgs?: "concat" | "first";
  /** When true, skip leading `NAME=value` positional tokens before the
   *  inner command — `env FOO=bar cmd`. (`env` puts its temp-env
   *  assignments in argv, not in the shell-level CallExpr.assigns.) */
  assignmentPrefix?: boolean;
  /** env's `-S` / `--split-string STR`: STR is split into a command and
   *  its arguments, so it is surfaced as a `wrapped-script` like `-c`.
   *  Arguments after STR are appended to that argv; they are returned in
   *  `args` of the `wrapped-script` result. */
  splitString?: boolean;
  /** Short-flag letters that turn the call into a lookup instead of an
   *  execution: `command -v rm` prints where `rm` is and runs nothing.
   *  A flag cluster containing any of these letters (`-v`, `-V`, `-pv`)
   *  makes `unwrapCall` return `plain`, never `wrapped`. */
  lookupFlagChars?: string;
}

const SHELL_SCHEMA: WrapperSchema = {
  flagsWithArg: new Set(),
  longEq: false,
  commandFlag: "-c",
};

/** Recognized wrappers. Lookup is exact-match on the resolved command
 *  name (basename matching is applied upstream in `resolveFlags`). */
export const WRAPPERS: Readonly<Record<string, WrapperSchema>> = {
  // sudo: short flags accept space- or equals-form; long flags accept
  // both `--user=root` (longEq) and `--user root` (space). Include both
  // in flagsWithArg so space-form long flags are consumed.
  sudo: {
    flagsWithArg: new Set([
      "-u",
      "-g",
      "-h",
      "-D",
      "-C",
      "-p",
      "-r",
      "-t",
      "-T",
      "-U",
      "--user",
      "--group",
      "--host",
      "--chdir",
      "--close-from",
      "--prompt",
      "--role",
      "--type",
      "--command-timeout",
      "--other-user",
    ]),
    longEq: true,
  },
  doas: {
    flagsWithArg: new Set(["-u", "-C"]),
    longEq: false,
  },
  run0: {
    flagsWithArg: new Set(),
    longEq: true,
  },
  pkexec: {
    flagsWithArg: new Set(["--user"]),
    longEq: true,
  },
  gosu: {
    flagsWithArg: new Set(),
    longEq: false,
    leadingPositionals: 1,
  },
  runuser: {
    flagsWithArg: new Set([
      "-u",
      "-g",
      "-G",
      "-s",
      "--user",
      "--group",
      "--supp-group",
      "--shell",
    ]),
    longEq: true,
    commandFlag: "-c",
    commandFlagGlued: true,
  },
  setpriv: {
    flagsWithArg: new Set([
      "--reuid",
      "--regid",
      "--groups",
      "--bounding-set",
      "--securebits",
      "--pdeathsig",
    ]),
    longEq: true,
  },
  su: {
    flagsWithArg: new Set(["-s", "-G", "--shell", "--supp-group"]),
    longEq: false,
    commandFlag: "-c",
    commandFlagGlued: true,
    leadingPositionals: 1,
  },
  // POSIX shell wrappers carrying a script via -c. Not privilege
  // escalators, but chained patterns like `pkexec sh -c "rm -rf /"`
  // hide the inner command; surface the script regardless.
  sh: SHELL_SCHEMA,
  bash: SHELL_SCHEMA,
  zsh: SHELL_SCHEMA,
  dash: SHELL_SCHEMA,
  ash: SHELL_SCHEMA,
  ksh: SHELL_SCHEMA,
  mksh: SHELL_SCHEMA,
  // Shell-execution primitives whose script comes from positional args.
  //   eval "rm -rf /" — args[1:] joined by spaces, re-parsed at runtime
  //   exec rm -rf /   — args[1:] replace the current process
  // exec is also handled as a normal wrapper since args[1:] IS the inner command.
  eval: { flagsWithArg: new Set(), longEq: false, commandFromArgs: "concat" },
  exec: { flagsWithArg: new Set(["-a"]), longEq: false },
  // builtin eval / exec / command run the builtin, so unwrap its inner call.
  builtin: { flagsWithArg: new Set(), longEq: false },
  // Command-introducing wrappers: run another command, like sudo/exec,
  // but are NOT privilege escalators and NOT script interpreters
  // (isShellInterpreter stays false - no commandFlag/commandFromArgs).
  //   env [-u N|-C D|NAME=val ...] cmd   - skip flags + assignment prefix
  //   timeout [flags] DURATION cmd       - skip one leading positional
  //   nice [-n N] cmd                    - value flag, then inner
  //   nohup cmd                          - bare prefix
  env: {
    flagsWithArg: new Set(["-u", "--unset", "-C", "--chdir"]),
    longEq: true,
    assignmentPrefix: true,
    splitString: true,
  },
  timeout: {
    flagsWithArg: new Set(["-s", "--signal", "-k", "--kill-after"]),
    longEq: true,
    leadingPositionals: 1,
  },
  nice: {
    flagsWithArg: new Set(["-n", "--adjustment"]),
    longEq: true,
  },
  nohup: {
    flagsWithArg: new Set(),
    longEq: false,
  },
  //   xargs [opts] cmd args              - runs cmd with stdin items appended.
  //     Value-taking options (GNU xargs; -J/-R/-S are BSD): the inner command
  //     is the first non-option word. Optional-argument forms (-e, -i, -l,
  //     --eof, --replace) take their value glued, so a single token. With no
  //     command xargs runs echo; that stays `plain`.
  xargs: {
    flagsWithArg: new Set([
      "-a",
      "-d",
      "-E",
      "-I",
      "-L",
      "-n",
      "-P",
      "-s",
      "-J",
      "-R",
      "-S",
      "--arg-file",
      "--delimiter",
      "--max-args",
      "--max-lines",
      "--max-chars",
      "--max-procs",
      "--process-slot-var",
    ]),
    longEq: true,
    gluedValueChars: "eil",
  },
  //   command [-p] cmd args - run cmd, skipping shell functions and aliases.
  command: {
    flagsWithArg: new Set(),
    longEq: false,
    lookupFlagChars: "vV",
  },
};

/** The schema for a command name, or undefined. Own keys only, so a command
 *  named `toString` or `constructor` is not an inherited Object member. */
export function lookupWrapper(name: string): WrapperSchema | undefined {
  return Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
}
