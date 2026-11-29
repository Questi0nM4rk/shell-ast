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
   *  When set, the wrapper produces a "wrapped-script" variant whose
   *  script field is built from positional args after the wrapper's
   *  own flags are consumed. */
  commandFromArgs?: "concat";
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
  /** Long spellings of the same lookup flags (`chrt --pid`, `ionice --pid=1`).
   *  Matched on the part before any `=`. */
  lookupFlags?: ReadonlySet<string>;
  /** Long spelling of `commandFlag` (`flock --command SCRIPT`,
   *  `--command=SCRIPT`). */
  commandLongFlag?: string;
  /** The words after the wrapper's own flags and leading positionals are a
   *  shell script, not a command: `watch` joins them and runs `sh -c`
   *  ("concat"), `sg GROUP CMD` passes one string to `/bin/sh` ("first"). */
  scriptFromRest?: "concat" | "first";
  /** When true, `leadingPositionals` are skipped only if they are all digits
   *  (`chrt PRIORITY cmd`, where the priority is optional for some policies). */
  leadingNumeric?: boolean;
  /** The first positional is a script file the wrapper runs in the current
   *  shell (`source FILE`, `. FILE`). Makes it a shell interpreter for
   *  `isShellInterpreter`, though no `-c` flag carries the script. */
  scriptFile?: boolean;
  /** Flags that make the words after the options a script for a shell, as
   *  `sudo -s CMD` / `-i CMD` / `--shell` / `--login` do. Matched as whole
   *  words, or as letters of a short cluster before any value-taking letter. */
  shellFlags?: ReadonlySet<string>;
  /** Flags whose value stands in for the leading positional, so it is not
   *  skipped again (`runuser -u root cmd` against `runuser -l root -c …`). */
  userFlags?: ReadonlySet<string>;
  /** A word like `+x` / `+e` is a flag, not the inner command (shells). */
  plusFlags?: boolean;
  /** A shell that reads its script from stdin when it is given no script file
   *  (`echo x | bash`, `echo x | fish`). `findStdinScripts` follows a pipe or
   *  redirect into it; `flagsWithArg` says which options take a value. */
  stdinShell?: boolean;
  /** The wrapper is a package manager that runs a program only under one of
   *  these subcommands (`npm exec`, `pnpm dlx`, `yarn exec`). The first
   *  non-option word must be one of them and is skipped; any other word
   *  (`npm install`) leaves the call `plain`. */
  subcommands?: ReadonlySet<string>;
  /** xargs: `-I R`, `-iR`, `--replace[=R]` name a replacement string; inner
   *  words holding it are filled from stdin, so they are not literals. */
  replaceString?: boolean;
  /** Flags that make a `scriptFromRest` wrapper run its words as an argv, with
   *  no shell between (`watch -x CMD ARGS`, `--exec`). The result is `wrapped`. */
  argvFlags?: ReadonlySet<string>;
  /** The inner words are shell syntax that the wrapper's own shell runs (zsh
   *  `repeat N …`). A body that opens with `{` or `!` is a block or a negated
   *  pipeline, not a command of that name, so it is `wrapped-opaque`; this
   *  makes the wrapper a shell interpreter for `isShellInterpreter`. */
  shellBody?: boolean;
}

const SHELL_SCHEMA: WrapperSchema = {
  // Options that take a value, so it is not mistaken for the script or the file.
  flagsWithArg: new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]),
  longEq: false,
  commandFlag: "-c",
  plusFlags: true,
  stdinShell: true,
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
    // The shell gets the words as `-c`, so they are a script.
    shellFlags: new Set(["-s", "-i", "--shell", "--login"]),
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
    commandLongFlag: "--command",
    // `runuser -l root -c …` names the user as a positional, `-u root` as a flag.
    leadingPositionals: 1,
    userFlags: new Set(["-u", "--user"]),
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
    commandLongFlag: "--command",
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
  //   fish -c SCRIPT / --command=SCRIPT; `-C` / `--init-command` also run code, so
  //   they are in OPAQUE_ARG_COMMANDS. No `+x` flags, and the value options are fish's.
  fish: {
    flagsWithArg: new Set([
      "-C",
      "-d",
      "-o",
      "-D",
      "-f",
      "--init-command",
      "--debug",
      "--debug-output",
      "--debug-stack-frames",
      "--features",
      "--profile",
      "--profile-startup",
    ]),
    longEq: true,
    commandFlag: "-c",
    commandLongFlag: "--command",
    stdinShell: true,
  },
  // `source FILE` / `. FILE` run FILE in the current shell, so FILE is a script
  // exactly as `bash FILE`: it surfaces as the inner command, and `source <(...)`
  // or `source $F` is wrapped-opaque.
  source: { flagsWithArg: new Set(["-p"]), longEq: false, scriptFile: true },
  ".": { flagsWithArg: new Set(), longEq: false, scriptFile: true },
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
    // `--help` and `--version` print and exit; `-0` with a command is an error.
    // Matched as whole words: in `-u0` the `0` is a variable name.
    lookupFlags: new Set(["--help", "--version", "--null", "-0"]),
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
  // zsh precommand modifiers and the short `repeat` loop (zshmisc(1),
  // "Precommand Modifiers" and "Alternate Forms For Complex Commands"). zsh
  // text is parsed as bash, where these are plain command words, so the table
  // names them: `noglob rm -rf *`, `nocorrect rm x`, `- rm x`, `repeat 3 rm x`.
  noglob: { flagsWithArg: new Set(), longEq: false },
  nocorrect: { flagsWithArg: new Set(), longEq: false },
  "-": { flagsWithArg: new Set(), longEq: false },
  repeat: {
    flagsWithArg: new Set(),
    longEq: false,
    leadingPositionals: 1,
    shellBody: true,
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
    replaceString: true,
  },
  //   Package runners: `npx [opts] pkg args`, `bunx pkg args`. The package's own
  //   binary is the inner command, so `npx rm -rf x` runs `rm`. `npx -c STR`
  //   runs STR in a shell.
  npx: {
    flagsWithArg: new Set([
      "-p",
      "--package",
      "-w",
      "--workspace",
      "--prefix",
      "--cache",
      "--userconfig",
      "--registry",
    ]),
    longEq: true,
    commandFlag: "-c",
    commandLongFlag: "--call",
  },
  bunx: { flagsWithArg: new Set(["-p", "--package"]), longEq: true },
  //   `npm exec` / `npm x`, `pnpm exec` / `pnpm dlx`, `yarn exec` / `yarn dlx`.
  //   Only these subcommands run a program; `npm install rm` stays plain.
  npm: {
    flagsWithArg: new Set([
      "-p",
      "--package",
      "-w",
      "--workspace",
      "--prefix",
      "--cache",
      "--userconfig",
      "--registry",
    ]),
    longEq: true,
    commandFlag: "-c",
    commandLongFlag: "--call",
    subcommands: new Set(["exec", "x"]),
  },
  //   pnpm exec -c / --shell-mode runs the words as one shell command.
  pnpm: {
    flagsWithArg: new Set(["-C", "--dir", "-F", "--filter", "--reporter"]),
    longEq: true,
    shellFlags: new Set(["-c", "--shell-mode"]),
    subcommands: new Set(["exec", "dlx"]),
  },
  yarn: {
    flagsWithArg: new Set(["--cwd", "-p", "--package"]),
    longEq: true,
    subcommands: new Set(["exec", "dlx"]),
  },
  //   ssh [opts] HOST [COMMAND]: the remote shell runs the words joined by
  //   spaces, so they are a script. No COMMAND is a login and stays plain. The
  //   local-command options (-o ProxyCommand=...) are in OPAQUE_ARG_COMMANDS.
  ssh: {
    flagsWithArg: new Set([
      "-B",
      "-b",
      "-c",
      "-D",
      "-E",
      "-e",
      "-F",
      "-I",
      "-i",
      "-J",
      "-L",
      "-l",
      "-m",
      "-O",
      "-o",
      "-p",
      "-Q",
      "-R",
      "-S",
      "-W",
      "-w",
    ]),
    longEq: false,
    leadingPositionals: 1,
    scriptFromRest: "concat",
  },
  //   GNU parallel [opts] COMMAND ARGS ::: INPUTS: the command is run through a
  //   shell. The `:::` words stay in the script, as extra arguments.
  parallel: {
    flagsWithArg: new Set([
      "-j",
      "--jobs",
      "-a",
      "--arg-file",
      "-S",
      "--sshlogin",
      "--sshloginfile",
      "--slf",
      "-N",
      "-n",
      "--max-args",
      "-L",
      "-l",
      "--max-lines",
      "-I",
      "-d",
      "--delimiter",
      "--colsep",
      "-C",
      "--results",
      "--joblog",
      "--retries",
      "--timeout",
      "--delay",
      "--workdir",
      "--wd",
      "-E",
      "--eof",
      "--load",
      "--memfree",
      "--tmpdir",
      "--env",
    ]),
    longEq: true,
    scriptFromRest: "concat",
  },
  //   trap [-lp] [--] ACTION SIGNAL...: ACTION is shell code that runs on the
  //   signal; -l / -p only list, so nothing is wrapped.
  trap: {
    flagsWithArg: new Set(),
    longEq: false,
    scriptFromRest: "first",
    lookupFlagChars: "lp",
  },
  //   `time -- cmd`: the shell keyword is parsed with `--` as the command name.
  "--": { flagsWithArg: new Set(), longEq: false },
  //   command [-p] cmd args - run cmd, skipping shell functions and aliases.
  command: {
    flagsWithArg: new Set(),
    longEq: false,
    lookupFlagChars: "vV",
  },
  // More command introducers, each from its man page (URLs in
  // tests/introducers-more.test.ts).
  setsid: { flagsWithArg: new Set(), longEq: false },
  stdbuf: {
    flagsWithArg: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
    longEq: true,
  },
  //   ionice -p/-P/-u act on running processes (lists of ids), nothing runs.
  ionice: {
    flagsWithArg: new Set(["-c", "-n", "--class", "--classdata"]),
    longEq: true,
    lookupFlagChars: "pPu",
    lookupFlags: new Set(["--pid", "--pgid", "--uid"]),
  },
  //   flock [opts] FILE CMD ARGS | flock [opts] FILE -c SCRIPT | flock FD
  flock: {
    flagsWithArg: new Set([
      "-w",
      "-E",
      "--timeout",
      "--wait",
      "--conflict-exit-code",
      "--start",
      "--length",
    ]),
    longEq: true,
    commandFlag: "-c",
    commandFlagGlued: true,
    commandLongFlag: "--command",
    leadingPositionals: 1,
  },
  //   script [opts] [FILE] (util-linux): -c / --command runs CMD in a pty. The
  //   FILE is a typescript log, so with no -c nothing is wrapped.
  script: {
    flagsWithArg: new Set([
      "-E",
      "-I",
      "-O",
      "-B",
      "-T",
      "-m",
      "-o",
      "--echo",
      "--log-in",
      "--log-out",
      "--log-io",
      "--log-timing",
      "--logging-format",
      "--output-limit",
    ]),
    longEq: true,
    commandFlag: "-c",
    commandFlagGlued: true,
    commandLongFlag: "--command",
    leadingPositionals: 1,
  },
  //   busybox APPLET args runs the applet (`busybox rm -rf /`, `busybox sh -c …`),
  //   so the applet is the inner command. --list and --install run nothing.
  busybox: {
    flagsWithArg: new Set(),
    longEq: false,
    lookupFlags: new Set(["--list", "--list-full", "--install"]),
  },
  //   chroot [opts] NEWROOT [CMD]; no CMD runs "$SHELL -i" and stays plain.
  chroot: {
    flagsWithArg: new Set(["--userspec", "--groups"]),
    longEq: true,
    leadingPositionals: 1,
  },
  //   watch joins its words and runs `sh -c`; with -x / --exec it runs them as an argv.
  watch: {
    flagsWithArg: new Set(["-n", "-q", "-s", "--interval", "--equexit", "--shotsdir"]),
    longEq: true,
    scriptFromRest: "concat",
    argvFlags: new Set(["-x", "--exec"]),
  },
  strace: {
    flagsWithArg: new Set([
      "-a",
      "-b",
      "-e",
      "-I",
      "-o",
      "-O",
      "-p",
      "-P",
      "-s",
      "-S",
      "-U",
      "-X",
      "-E",
      "-u",
      "--env",
      "--attach",
      "--user",
      "--argv0",
      "--detach-on",
      "--output",
      "--syscall-limit",
      "--trace",
      "--trace-path",
      "--signal",
      "--status",
      "--columns",
      "--abbrev",
      "--verbose",
      "--raw",
      "--read",
      "--write",
      "--inject",
      "--fault",
      "--string-limit",
      "--const-print-style",
    ]),
    longEq: true,
  },
  ltrace: {
    flagsWithArg: new Set([
      "-a",
      "-A",
      "-D",
      "-e",
      "-F",
      "-l",
      "-n",
      "-o",
      "-p",
      "-s",
      "-u",
      "-w",
      "-x",
      "--align",
      "--debug",
      "--library",
      "--indent",
      "--output",
      "--where",
    ]),
    longEq: true,
  },
  //   Namespace flags (-m -u -i -n -p -U -C -T) take an optional value, glued
  //   only; the others take a value as the next word.
  unshare: {
    flagsWithArg: new Set([
      "-R",
      "-w",
      "-S",
      "-G",
      "-l",
      "--root",
      "--wd",
      "--setuid",
      "--setgid",
      "--load-interp",
      "--propagation",
      "--setgroups",
      "--map-user",
      "--map-group",
      "--map-users",
      "--map-groups",
      "--owner",
      "--monotonic",
      "--boottime",
    ]),
    longEq: true,
    gluedValueChars: "muinpUCT",
  },
  nsenter: {
    flagsWithArg: new Set(["-t", "-N", "-W", "--target", "--net-socket", "--wdns"]),
    longEq: true,
    gluedValueChars: "muinpCUTSGrw",
  },
  "systemd-run": {
    flagsWithArg: new Set([
      "-H",
      "-M",
      "-C",
      "-u",
      "-p",
      "-E",
      "--host",
      "--machine",
      "--capsule",
      "--unit",
      "--property",
      "--description",
      "--slice",
      "--expand-environment",
      "--service-type",
      "--uid",
      "--gid",
      "--nice",
      "--working-directory",
      "--root-directory",
      "--setenv",
      "--output",
      "--json",
      "--job-mode",
      "--background",
      "--path-property",
      "--socket-property",
      "--timer-property",
      "--on-active",
      "--on-boot",
      "--on-startup",
      "--on-unit-active",
      "--on-unit-inactive",
      "--on-calendar",
    ]),
    longEq: true,
  },
  //   sg GROUP [-c] COMMAND: COMMAND is one string run by /bin/sh.
  sg: {
    flagsWithArg: new Set(),
    longEq: false,
    commandFlag: "-c",
    leadingPositionals: 1,
    scriptFromRest: "first",
  },
  //   chrt [opts] [PRIORITY] cmd; -p and -m act on a running pid or print.
  chrt: {
    flagsWithArg: new Set([
      "-T",
      "-P",
      "-D",
      "--sched-runtime",
      "--sched-period",
      "--sched-deadline",
    ]),
    longEq: true,
    leadingPositionals: 1,
    leadingNumeric: true,
    lookupFlagChars: "pm",
    lookupFlags: new Set(["--pid", "--max"]),
  },
  //   taskset [opts] MASK|LIST cmd; -p acts on a running pid.
  taskset: {
    flagsWithArg: new Set(),
    longEq: false,
    leadingPositionals: 1,
    lookupFlagChars: "p",
    lookupFlags: new Set(["--pid"]),
  },
  //   The time binary (bare `time` is a shell keyword, not a call).
  time: {
    flagsWithArg: new Set(["-f", "-o", "--format", "--output"]),
    longEq: true,
  },
  // Command introducers from their man pages: `CMD [options] COMMAND ARGS`.
  unbuffer: { flagsWithArg: new Set(), longEq: false },
  chronic: { flagsWithArg: new Set(), longEq: false },
  eatmydata: { flagsWithArg: new Set(), longEq: false },
  fakeroot: {
    flagsWithArg: new Set(["-l", "-i", "-s", "-b", "--lib", "--faked", "--fd-base"]),
    longEq: true,
  },
  //   valgrind takes every value as --opt=value.
  valgrind: { flagsWithArg: new Set(), longEq: true },
  firejail: { flagsWithArg: new Set(), longEq: true },
  proxychains: { flagsWithArg: new Set(["-f"]), longEq: false },
  proxychains4: { flagsWithArg: new Set(["-f"]), longEq: false },
  //   torsocks on|off|show|sh are modes, not commands; stays a known gap.
  torsocks: {
    flagsWithArg: new Set([
      "-u",
      "-p",
      "-a",
      "-P",
      "--user",
      "--pass",
      "--address",
      "--port",
    ]),
    longEq: true,
  },
};

/** Commands that run code given in an option's value, in a language this
 *  library does not parse (vim's ex commands, gdb's commands, fish's init
 *  command). Any use of such an option is `wrapped-opaque`: the call is marked
 *  instead of emulated. */
export interface OpaqueArgs {
  /** Options whose value is code; matched whole or before an `=`. */
  flags: ReadonlySet<string>;
  /** A word starting with `+` is a command too (`vim +'!cmd'`). */
  plus?: boolean;
  /** Short-flag clusters carrying one of `letters` before any `stop` letter
   *  (whose value is glued on) hold a program: `perl -lne`, `python -Bc`. */
  clusters?: { letters: string; stop: string };
  /** A flag whose value is code only when it matches `pattern` (`ssh -o
   *  ProxyCommand=...`); the value is the next word or glued to a short flag.
   *  A dynamic value counts as code. */
  optionCode?: { flags: ReadonlySet<string>; pattern: RegExp };
  /** An awk program is a positional word: any word not starting with `-`
   *  that matches this runs a command (`system(...)`, `| "cmd"`). */
  programPattern?: RegExp;
}

const VIM_OPAQUE: OpaqueArgs = { flags: new Set(["-c", "--cmd"]), plus: true };
const GDB_OPAQUE: OpaqueArgs = {
  flags: new Set([
    "-ex",
    "--ex",
    "-iex",
    "--iex",
    "-x",
    "-ix",
    "--eval-command",
    "--init-eval-command",
    "--command",
    "--init-command",
  ]),
};

const PYTHON_OPAQUE: OpaqueArgs = {
  flags: new Set(["-c"]),
  clusters: { letters: "c", stop: "mWXQ" },
};
const PERL_OPAQUE: OpaqueArgs = {
  flags: new Set(["-e", "-E"]),
  clusters: { letters: "eE", stop: "iIMmxdDVCF" },
};
const RUBY_OPAQUE: OpaqueArgs = {
  flags: new Set(["-e"]),
  clusters: { letters: "e", stop: "IrCKEFix" },
};
const NODE_OPAQUE: OpaqueArgs = { flags: new Set(["-e", "--eval", "-p", "--print"]) };
const AWK_OPAQUE: OpaqueArgs = { flags: new Set(), programPattern: /\bsystem\s*\(|\|/ };

export const OPAQUE_ARG_COMMANDS: Readonly<Record<string, OpaqueArgs>> = {
  vim: VIM_OPAQUE,
  vi: VIM_OPAQUE,
  nvim: VIM_OPAQUE,
  view: VIM_OPAQUE,
  ex: VIM_OPAQUE,
  gvim: VIM_OPAQUE,
  gdb: GDB_OPAQUE,
  fish: { flags: new Set(["-C", "--init-command"]) },
  // Interpreters of a language this library does not parse: an inline program
  // (`python -c`, `perl -e`, `node -e`, `awk 'BEGIN{system(...)}'`) is marked,
  // not emulated. A script file (`python x.py`) is not an inline program.
  python: PYTHON_OPAQUE,
  python2: PYTHON_OPAQUE,
  python3: PYTHON_OPAQUE,
  perl: PERL_OPAQUE,
  ruby: RUBY_OPAQUE,
  node: NODE_OPAQUE,
  nodejs: NODE_OPAQUE,
  php: { flags: new Set(["-r"]) },
  lua: { flags: new Set(["-e"]) },
  awk: AWK_OPAQUE,
  gawk: AWK_OPAQUE,
  mawk: AWK_OPAQUE,
  nawk: AWK_OPAQUE,
  ssh: {
    flags: new Set(),
    optionCode: {
      flags: new Set(["-o"]),
      pattern: /^\s*(?:proxycommand|localcommand|knownhostscommand)\b/i,
    },
  },
};

/** The opaque-option table for a command name, or undefined. Own keys only. */
export function lookupOpaqueArgs(name: string): OpaqueArgs | undefined {
  // `python3.12`, `python3.11` are the python entry.
  const key = /^python[0-9.]+$/.test(name) ? "python" : name;
  return Object.hasOwn(OPAQUE_ARG_COMMANDS, key) ? OPAQUE_ARG_COMMANDS[key] : undefined;
}

/** The schema for a command name, or undefined. Own keys only, so a command
 *  named `toString` or `constructor` is not an inherited Object member. */
export function lookupWrapper(name: string): WrapperSchema | undefined {
  return Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
}
