# shell-ast rewrite: design

One call: `analyze(text, specSets?, opts?) -> Execution[]`. The library parses and describes; it never
executes and never decides allow or deny (that is hook-kit). Input claims come from the six research
lanes (86 confirmed, 20 corrected, 1 refuted and dropped); lane ids are in brackets. A claim marked
"measured" was checked by us on the unpacked @withfig/autocomplete 2.692.3.

Labels: **measured** = we ran it, **doc** = read in a primary source, **design** = our choice.

## 0. Output contract

```ts
type Certainty = "exact" | "dynamic" | "opaque" | "no-spec";

interface Execution {
  program: string;                    // basename-normalised; "" never
  subcommand?: string[];              // ["worktree","add"]
  options: Record<string, OptionUse>; // key = canonical id, order of flags lost, order of values kept
  operands: Operand[];                // after options and after "--"
  via: Via[];                         // outermost wrapper first
  context: Context;                   // pipeline/subshell/background/process-subst/function/trap
  certainty: Certainty;
  reasons: ReasonCode[];              // why not exact; empty when exact
  span: { start: number; end: number };  // byte offsets in text
}
interface OptionUse { count: number; values: Value[] }   // values in command-line order
type Value = { kind: "literal"; text: string } | { kind: "dynamic"; raw: string };
interface Via {
  program: string;
  meaning: { runAs?: string; cwd?: string; env?: Record<string,Value>; unsetEnv?: string[];
             remote?: { kind: "host" | "container" | "pod" | "machine"; target: Value };
             chroot?: string; replacesShell?: boolean; noExecute?: boolean; confirmFirst?: boolean; asyncBg?: boolean };
}
```

`-rf`, `-r -f`, `--recursive --force`, and `--recur --for` (abbreviation, GNU spec) all give
`options = { recursive: {count:1}, force: {count:1} }`. Certainty is the minimum over the whole
Execution: one dynamic operand does not make the options dynamic, but the Execution reports it in `reasons`.

Reason codes (one error system, stable): `no-spec`, `dynamic-word`, `dynamic-program`, `unknown-option`,
`ambiguous-abbrev`, `missing-value`, `opaque-script`, `native-code`, `startup-file`, `alias-unread`,
`parse-unsupported`, `repeated-flag`.

## 1. Engine rules (generic splitting, used when a spec is missing and as the base when it exists)

Two modes. **Spec mode**: the spec says which options take values, order, abbreviation. **No-spec mode**:
the engine knows nothing about the program, so it never claims a value and never expands what it cannot
verify; certainty is `no-spec`.

| # | Rule | Test example | Source |
|---|------|--------------|--------|
| E1 | Bare `--` (not a value of an option) ends options; it is not an operand; all later words are operands. Only the first counts. | `rm -f -- -r` -> options {force}, operands [`-r`]. `cmd --out -- x` with `--out` taking a value: `--` is the value, not a terminator. | posix-double-dash, GL-09 |
| E2 | A lone `-` is an operand (stdin/stdout), never an option. Two or more are unspecified by POSIX, so certainty drops to `dynamic`. | `cat - file` -> operands [`-`,`file`] | posix-lone-hyphen |
| E3 | Cluster `-abc`: walk letters; a letter taking a value ends the cluster and takes the rest of the word, or the next word if empty. No-spec: expand only pure ASCII letters, as flags, and only the last letter is flagged "may take next word". Words with digits or punctuation (`-O2`, `-=x`) stay one token. | spec a,b flag, c value: `-abc v` = a,b,c=v; `-acv` = a, c=v; `-cab` = c=`ab`. No-spec `-rf` = r,f, certainty no-spec. | posix-cluster, GL-05; src/flags.ts isCombinedShortFlag (current code) |
| E4 | Short option with a required value: glued or separate are identical. | `-ofile` == `-o file`; `-abofile` = a, b=`ofile` | posix-glued-mandatory, GL-05 |
| E5 | Short or long option with an optional value takes it only when glued (`-fVAL`, `--color=always`); a following word is an operand. | `--color always` -> operand `always`; `--color=always` -> value | posix-optional-arg-adjacent, GL-04 |
| E6 | Long option `--name=value` splits on the first `=`. Required value without `=` takes the next word even if it starts with `-`. | `--out --force` with `--out` required -> out=`--force` | GL-03 |
| E7 | Long names resolve exact-first, then unique prefix, else error `ambiguous-abbrev`. Two aliases of the same option are not ambiguous under getopt_long (glibc detail; under getopt_long_only they are). | GNU spec with `--recursive`: `--recur` = recursive; `--re` with `--readonly` also present -> `ambiguous-abbrev` | GL-01, GL-02 (corrected), posix gnu-long-options (corrected) |
| E8 | **Abbreviation is per spec: on for `dialect: "gnu"`, off otherwise and always off in no-spec mode.** Why on: real GNU tools accept `rm --recur`, so a policy keyed on `recursive` that ignored abbreviations is bypassed. Why off in no-spec: without the full name set uniqueness cannot be decided, so `--recur` stays as an unknown raw name. | GNU `rm --forc` = force; no-spec `foo --forc` -> option id `--forc` raw, no-spec | GL-01, design |
| E9 | Ordering is a spec field: `permute` (GNU default, options may follow operands) or `stop` (POSIX, and every wrapper: the first operand starts the wrapped command). No-spec default: permute for words starting with `-`, but a word after an unknown flag is never claimed as that flag's value. | GNU `sort file -r` -> r; POSIX spec: operands [`file`,`-r`]; `env -i FOO=1 cmd -x` keeps `-x` for `cmd` | posix-options-before-operands, GL-06, GL-10, gnu-coreutils-option-operand-order |
| E10 | `POSIXLY_CORRECT` is never read from the live environment. It is a parameter of `analyze` (`opts.posixlyCorrect`) that turns every `permute` spec into `stop`; an inline `POSIXLY_CORRECT=1 cmd` in the text sets it for that one command. | `POSIXLY_CORRECT=1 ls f -l` -> operands [`f`,`-l`] | GL-06, GL-10 |
| E11 | Repeated option with value: values kept in order. Repeated flag without value: count kept; certainty `dynamic` only when the spec says repeats are undefined. | `git -c a=1 -c b=2` -> values [`a=1`,`b=2`] | posix-option-order-repeat, GL-16 |
| E12 | Unknown option in a known spec: kept under raw name, reason `unknown-option`, certainty `opaque` when the option precedes a command position (the wrapped command cannot be found), else `dynamic`. Missing value for a required option: `missing-value`. | `sudo -Z make` with `-Z` not in spec -> opaque | posix-unknown-option-error, posix-getopt-missing-arg |
| E13 | A spec with no options still consumes a leading `--`. | `foo -- -myfile` -> operands [`-myfile`] | posix-operands-no-options |
| E14 | Dynamic words: a word that is not fully literal (`$x`, `$(..)`, glob in zsh `${~x}`) in an option-name position makes everything after it unknown (certainty `opaque`); in a value or operand position it is a `dynamic` Value and splitting continues. | `rm $F -r` -> r is found; `rm $F` operand dynamic; `$OPT file` -> opaque | design (extends current `DYNAMIC` sentinel in src/flags.ts) |
| E15 | Numeric values: range checks belong to a spec that narrows the range, not to the engine. | none in engine | posix-numeric-options (corrected) |

Per-tool grammar the generic rules cannot express (each is a spec feature, section 3, not engine code):
`find` (paths then predicates, GL-11), `dd` (`key=value` operands, GL-12), `tar` (first word without dash
is letters, GL-13 corrected: `cfz` is f and z separately), `ps` (BSD letters without dash, GL-14), `java`
(stops at `-jar`/main class, GL-15), `git` (global options, then subcommand, then its own options, GL-16),
`head -5` (obsolete, only first argument, GNU; posix-head-number-obsolete), `getopt_long_only` single-dash
long names (gnu-getopt-long-only), `-W foo` as `--foo` (GL-08), return-in-order mode (GL-07).

## 2. Shell-level rules: what runs commands

Parser: mvdan/sh 3.14.1. bash variant is the default. `LangZsh` is documented by mvdan as "experimental
and incomplete" and release notes list only `${=x}`, `${~x}`, `${^x}`, `;|` [mvdan-lang-zsh-experimental,
mvdan-zsh-3-14-0-syntax]. **A zsh-only construct the parser rejects throws `ParseError` (reason
`parse-unsupported`); it is never re-read as bash.** Glob qualifiers and precommand modifiers must each
be tested against the parser before a rule claims them.

Reporting vocabulary: **resolved** = nested commands become their own Executions, `certainty: exact` if
literal; **dynamic** = program or script is known only at run time; **opaque** = something runs that the
text does not contain.

### bash (and POSIX sh)

| Construct | Runs | analyze() reports | Source |
|-----------|------|-------------------|--------|
| `eval a b` | args joined by one space, parsed again | wrapper `eval`, operand kind script (concat). Literal -> inner Executions exact. Any dynamic word -> inner `dynamic`, reason `opaque-script` | bash.eval.concat |
| `exec [-cl] [-a n] cmd` | replaces the shell with a PATH program (never a function or builtin) | via `exec`, meaning `replacesShell`. Without a command: no Execution (redirections only). Text after it on that path does not run. | bash.exec.replace |
| `builtin x`, `command [-p] x` | skip functions; `command -v/-V` prints, runs nothing | wrapper; the next word is the program and function lookup is skipped. `-v/-V`: Execution of `command` itself with `noExecute`, no inner. | bash.builtin.skipsFunctions |
| `. f`, `source f` | file read in the current shell | operand kind script-file. File not in text -> `opaque`, reason `opaque-script`. Bare name (no `/`): `dynamic`, PATH and cwd decide. | bash.dot.searchPath |
| `enable -f x name` | loads native code | `opaque`, reason `native-code`. `enable -n name` makes later names mean something else: after it, builtin-table knowledge is off for the rest of the text. | bash.enable.loadsCode |
| `time [-p] pipeline` | reserved word; the pipeline runs | not a wrapper: the pipeline's commands are Executions; `-p` belongs to `time`. `/usr/bin/time` (no keyword) is a spec wrapper. | bash.time.keyword, TIME-1 |
| `coproc [NAME] cmd` | cmd async in a subshell | Execution with context `background`, via `coproc` | bash.coproc.async |
| `<(cmd)`, `>(cmd)` | cmd async | nested Executions, context `process-subst`; the outer operand is a dynamic path | bash.procsub.async |
| `bash`, `sh` with no script operand, fed by heredoc or pipe | stdin is the script | script = heredoc body; exact if literal; pipe from a non-literal source -> `dynamic` | bash.stdin.script |
| `bash -c S`, `bash file`, `bash -s` | S, file or stdin as script | shell spec with option `-c` of kind script | (current SHELL_SCHEMA) |
| `NAME=v cmd` | assignments go to cmd's environment, not to its operands | `via` pseudo-entry `env` on that Execution; a bare `NAME=v` is not an Execution | bash.simple.order (corrected) |
| search order | function (if defined in the text), builtin, PATH, else 127; a name with `/` skips function and builtin | program resolved: function defined in text -> nested body; otherwise program name, `dynamic` only when PATH matters | bash.search.order |
| alias | not expanded in a non-interactive shell unless `shopt -s expand_aliases`; takes effect on the next line read | no `expand_aliases` in text: names are plain. With it: read `alias` definitions in order; an alias whose body is not literal -> `dynamic`, reason `alias-unread` | bash.alias.nonInteractive |
| `BASH_ENV=f bash ...` | f is run first (code applies to `-c` too) | any text that sets `BASH_ENV` before a bash start -> `opaque`, reason `startup-file` | bash.env.BASH_ENV |
| POSIX special builtins | run before a function of the same name | only if `opts.mode = "posix"`; default bash mode does not follow it for every name | posix.specialBuiltins |
| `$(cmd)`, backticks, `( cmd )`, pipelines, `&&`/`||`, `&` | not lane-researched; plain POSIX | nested Executions with the matching `context` | design (current AST walk) |

### zsh

| Construct | analyze() reports | Source |
|-----------|-------------------|--------|
| `noglob cmd` | wrapper, operands marked literal (no glob expansion) | zsh-noglob-literal-words |
| `nocorrect` | only the first word, only first among modifiers; no effect non-interactively; stripped | zsh-precommand-nocorrect-first |
| `exec -c -a n cmd` | like bash `exec`; also skips `TRAPEXIT` and `zlogout` | zsh-exec-no-trapexit-no-zlogout |
| `=cmd` | expands to the full path of cmd, anywhere an unquoted word starts with `=`; when no such command exists the whole command aborts with exit 1 (corrected). Program name is `dynamic` | zsh-equals-expansion (corrected) |
| glob qualifier `*(e:code:)`, `*(+fn)` | code runs while expanding: word is `opaque`, reason `opaque-script`; operands not claimed | zsh-glob-qualifier-executes-code |
| `${~var}` | glob result depends on the filesystem: `dynamic` | zsh-glob-subst-brace |
| `() { body } args` | any unnamed function runs at its definition point, with or without args. mvdan does not agree: the multi-line form parses as a FuncDecl and the one-line form with args fails to parse. So: run the body if it is an immediate call; on a parser failure throw, do not guess | zsh-anonymous-function-immediate (corrected) |
| `{ try } always { cleanup }` | both blocks are effects; always-block runs after run-time errors, but not after a syntax error. mvdan does not implement the block: parse failure throws | zsh-always-block (corrected) |
| `autoload -Uz fn` | name has no body in the text: program `dynamic` (fpath) | zsh-autoload-fpath |

`analyze` takes `shell: "bash" | "zsh" | "posix"` (default `bash`). It is not auto-detected from a shebang or the text.

## 3. Spec format

### Decision: define our own format as plain JSON-serialisable TypeScript data. Do not adopt Fig. Do not convert Fig wholesale.

Why:
- **Fig lacks what the engine needs.** Fig `Option.name` is a string or array with no canonical id; no
  `permute|stop` ordering; no abbreviation flag; no "optional value, glued only" (it has
  `requiresSeparator`, a different idea); no wrapper meaning; no script operand beyond `isScript`; no
  terminator for `find -exec`. [fig-type-model]
- **Fig data is wrong for us** (measured): `rm` has `[-r,-R] -P -d -f -i -v`, no `--recursive`/`--force`
  (BSD-centric); `sudo` has only `-g -h -u` (no `-E -i -s -n`); `find` has nine BSD options and no
  `-exec/-name/-type` [fig-find-gap]; no `nohup timeout nice bash sh zsh eval doas watch stdbuf ionice
  chroot parallel strace flock unshare nsenter setpriv awk perl pacman mkfs` (measured: files absent
  from 739).
- **Fig files are minified JS modules** (`var e={name:"rm",...}`), 66 of them with `isCommand`, 16 with
  `isScript` (measured; lane count confirmed). `loadSpec` is dynamic. Using them as a runtime format
  means executing foreign JS in a library whose rule is "never executes".
- **Usage (KDL, MIT)** and **carapace (YAML, MIT)** are good references for value syntax (`-v=`,
  `--optarg?`, `*` repeat) but neither has our `via` meaning; a KDL parser would be a new dependency
  [usage-licence-model, carapace-format].
- Where Fig helps: the *shape* is familiar (options, subcommands, args, `isCommand`) and its
  subcommand/option name lists for `git`, `docker`, `kubectl` (357 KB, 96 KB, 79 KB) are large data we
  would not retype. That is a one-time dev script, not a format.

**Licence note.** `LICENSE` in the package is the MIT text (Copyright 2021 Hercules Labs Inc.) while
`package.json` says `ISC` (measured, both). The owner stated ISC; the file says MIT. Both are permissive
and need the notice kept. Rule: any generated file that derives from Fig keeps the copyright line in
its header and the repo gets a THIRD_PARTY entry; which of the two names goes in it is the owner's call
(decision 2). Types package `@withfig/autocomplete-types` is MIT. Do not copy code or data from
bash-completion (GPL-2.0) or zsh completions (partly GPL); reading them to learn the rule is fine
[licences-summary].

### Types

```ts
type Dialect = "gnu" | "posix" | "bsd";

interface SpecSet { id: string; specs: Spec[] }          // a set is a file/array; sets are layered

interface Spec {
  program: string;                  // match on basename: "git" matches /usr/bin/git
  dialect: Dialect;                 // gnu -> permute+abbreviate; posix/bsd -> stop, no abbreviation
  order?: "permute" | "stop";       // overrides dialect default
  abbreviate?: boolean;             // overrides dialect default
  longOnly?: boolean;               // single-dash long names (getopt_long_only)
  options: OptionSpec[];            // program-level options (global for git/docker/kubectl)
  subcommands?: SubcommandSpec[];
  operands?: OperandSpec[];         // ordered slots
  wrapper?: WrapperMeaning;         // present = this program runs something else
  suppressExec?: { flags: string[] };   // `command -v`, `doas -C`: nothing runs
  keyValueOperands?: boolean;       // dd
  oldStyleFirstWord?: boolean;      // tar cvf
  plusFlags?: boolean;              // `+e`, `+o` in shells
}

interface SubcommandSpec {
  names: string[];                  // ["worktree"], aliases allowed
  options: OptionSpec[];            // scoped: valid after the subcommand word only
  subcommands?: SubcommandSpec[];
  operands?: OperandSpec[];
  wrapper?: WrapperMeaning;         // docker exec, kubectl exec, npm exec
}

interface OptionSpec {
  id: string;                       // canonical, lowercase-kebab: "recursive"
  names: string[];                  // ["-r","-R","--recursive"]; first long name is display name
  takesValue: "none" | "required" | "optional-glued";   // required: glued or separate; optional-glued: never takes next word
  valueKind?: "string" | "number" | "path" | "user" | "host" | "env-assign" | "script" | "argv-string";
  repeatable?: boolean | "undefined";   // "undefined" = POSIX: repeated flag has no defined meaning
  meaning?: OptionMeaning;          // feeds Via.meaning
  endsOptions?: boolean;            // -jar, --: stop option parsing after it
  danger?: "destructive" | "privilege" | "network" | "irreversible";  // data for hook-kit, not a verdict
}

type OptionMeaning =
  | { runAs: "value" | "root" } | { cwd: "value" | "home" } | { env: "value" } | { unsetEnv: "value" }
  | { remote: "host" | "container" | "pod" | "machine" } | { chroot: "value" }
  | { viaShell: true }              // sudo -s/-i, run0 -i: the rest is a script for a shell
  | { replaceString: true };        // xargs -I

type OperandSpec =
  | { kind: "value"; name: string; optional?: boolean; variadic?: boolean; meaning?: OptionMeaning }
  | { kind: "path"; name: string; variadic?: boolean; stdinDash?: boolean }
  | { kind: "assignments" }                                  // env NAME=v
  | { kind: "command"; terminator?: string[] }               // rest is argv; find -exec ends at ; or +
  | { kind: "script"; join: "concat" | "first" | "stdin" }   // rest is a string for a shell (watch, sg, eval)
  | { kind: "script-file" };                                 // source FILE

interface WrapperMeaning { introduces: "command" | "script"; defaultMeaning?: Partial<Via["meaning"]> }
```

How the current `WrapperSchema` maps (nothing is lost; the field list shrinks to one grammar):

| WrapperSchema field | New form |
|---|---|
| `flagsWithArg` | `OptionSpec.takesValue: "required"` |
| `longEq` | built in: every long option accepts `=value` |
| `commandFlag`, `commandLongFlag` | option with `valueKind: "script"` |
| `commandFlagGlued` / `gluedValueChars` | `takesValue: "optional-glued"` or required (E4) |
| `leadingPositionals`, `leadingNumeric` | `operands: [{kind:"value", ...}, {kind:"command"}]` (numeric: `optional: true`, `valueKind: "number"`) |
| `commandFromArgs`, `scriptFromRest` | `{kind:"script", join}` |
| `assignmentPrefix` | `{kind:"assignments"}` operand slot |
| `splitString` (env -S) | option `valueKind: "argv-string"` |
| `lookupFlagChars`, `lookupFlags` | `suppressExec` |
| `shellFlags` | option `meaning: {viaShell:true}` |
| `userFlags` | option `meaning: {runAs:"value"}`, operand slot omitted when present |
| `plusFlags`, `stdinShell` | `plusFlags`, `{kind:"script", join:"stdin"}` |
| `subcommands` (npm exec) | `SubcommandSpec` with `wrapper` |
| `replaceString` | option `meaning: {replaceString:true}` |
| `GLOBAL_VALUE_FLAGS[tool]` | `Spec.options` of that tool, `takesValue:"required"` (git, docker, kubectl, make, tar, xargs, aws, gcloud, terraform, npm, cargo, gh) |

The `ResolveFlagsOptions.globalFlags` hook goes away: a user adds an override set instead.

### Merge rules for user sets

`analyze(text, [mySet, orgSet])`: layers apply last-wins on top of the built-in `default` set. There is
one rule at each level and one error.

1. **Replace by default.** A `Spec` with `program: "rm"` in a later set replaces the whole earlier
   `rm`. This is the safe case: no half-merged tool.
2. **Extend on request.** `{ program: "rm", extends: true, options: [...] }` merges: options by
   canonical `id` (later replaces earlier with the same id), subcommands by first name (recursively),
   `operands` and `wrapper` replace if given, omitted fields keep the earlier value.
3. **Disable.** `{ program: "foo", remove: true }` makes it `no-spec`.
4. **Conflict.** Within one resolved scope, two options sharing a name (`-r`) under different ids, or
   a name in two subcommands of one level, throws `SpecError` with code `spec-name-clash` at load, never
   at analyze time and never silently.
5. **Order is explicit.** Sets are an array; the engine reads no file system. Loading files is the caller's job.
6. A spec is valid when a document check passes at load: unique ids, `takesValue: "optional-glued"`
   has no `valueKind: "script"`, a `command` operand is last, a wrapper has a command or script operand.

## 4. Default set v1

Principle: ship what lets `analyze` find the inner command or the destructive operand correctly.
Fig column: **base** = usable as a starting list (names, subcommands) but needs correction; **names
only** = present but wrong for GNU; **write** = absent or wrong, write from man pages (GNU first).
"Unverified" items stay `no-spec` until read: `docker run` position, `parallel` shell semantics,
`run0 -u` short form, `nsenter -S/-G` (local `--help`: optional value; treat as `optional-glued`), `firejail`,
`torsocks`, `proxychains`.

**A. Shell builtins and shells** (they run text; most urgent)
| Program | Why | Fig |
|---|---|---|
| `eval` | script from args | write (absent) |
| `exec`, `command`, `builtin`, `source`/`.` | wrapper, lookup skip, script file | Fig has `exec`, `command`, `source` with `isCommand` only; write the rest |
| `bash sh dash ksh zsh fish` | `-c`, stdin script, script file, `+o` flags | write (absent) |
| `time` (GNU `/usr/bin/time`), `nohup`, `nice` | command introducers | `time` base; write the others |
| `trap` | runs a string as script (not lane-researched; add after a check) | write |

**B. Privilege and identity wrappers** (meaning: runAs, cwd, chroot)
| `sudo` | gaps in the registry: `-a -c -R` and long forms; `-h` is host with a value, help without (SUDO-2: our choice, ambiguous -> opaque) | Fig measured incomplete; write |
|---|---|---|
| `doas` | `-a`; `-C` and `-L` do not run, `-s` has no command | absent, write |
| `run0` | `-u -g -D` take values; `-i`/`--via-shell` make a script | absent, write |
| `pkexec`, `su`, `runuser`, `sg`, `gosu`, `setpriv`, `chroot` | su: add `-g -w`; setpriv: add `--ruid --euid --rgid --egid --inh-caps --ambient-caps --ptracer --selinux-label --seccomp-filter` | `su` names only, rest write |

**C. Command introducers** (meaning mostly context)
| `env` | add `-a/--argv0`; `-C -u -S` as registry | Fig `env` has isCommand; base for `name=value` slot, write the rest |
|---|---|---|
| `timeout`, `nice`, `ionice`, `chrt`, `stdbuf`, `flock`, `watch` | positional DURATION or PRIORITY; `watch -x` is argv, else `sh -c` (WATCH-1); chrt `-U -X` unverified locally | absent, write |
| `xargs` | GNU `-E -I -L -n -P -s -a -d`; `-e -i -l` glued; BSD `-J -R -S` behind `dialect:"bsd"` (XARGS-1) | Fig has `isCommand`; base, correct to GNU |
| `find` | paths then predicates; `-exec/-execdir` end at `;` or `+`; `-ok/-okdir` `confirmFirst`; `-delete` destructive; `-L -H -P -D -O` only before first path | Fig is BSD, unusable: write |
| `parallel` | `-S` host; shell semantics unverified | absent, write |

**D. Containers, remote, runners** (meaning: remote, cwd, env)
| `ssh` | remote host + command (script string for the remote shell) | Fig base for option arity |
|---|---|---|
| `docker exec` | container then argv; `-u -w -e` meaning (DOCKER-1). `docker run`: no-spec until the usage line is read | Fig `docker` 96 KB: base for global flags and subcommand names; add exec positions |
| `kubectl exec` | pod, then `--`, then argv; `-n -c --context` | Fig base for global flags; add `--` slot |
| `systemd-run`, `nsenter`, `unshare` | `-H -M -E`; namespace flags | absent (`unshare nsenter`), write |
| `npx`, `bunx`, `npm exec`, `pnpm dlx`, `yarn exec` | package then argv; `bunx --cwd` gap, `npx -c` script | Fig has `npx bunx npm`: names only, write exec shapes |

**E. Destructive or risky file tools** (meaning: `danger` tag for hook-kit)
| `rm`, `mv`, `cp`, `ln`, `shred`, `truncate`, `chmod`, `chown`, `tee`, `rsync`, `tar`, `dd` | recursive/force, overwrite, targets | Fig has all except `mkfs`, but **names only**: BSD flags, no long names (measured for `rm`); write from GNU man pages |
|---|---|---|
| `dd` | `key=value` operands (`if of bs count conv`) | Fig present, wrong shape: write |
| `tar` | old-style first word | Fig 27 KB: names only, write |
| `mkfs`, `mount`, `umount`, `sed -i`, `awk`, `perl` | formatting and in-place edit | `mount sed` base; `mkfs umount awk perl` absent |

**F. Network**
| `curl`, `wget`, `scp` | download-to-path, `-o`, `-T` upload, `-d @file` | Fig `curl` (19 KB) base; wget/scp base, check against GNU/OpenSSH |

**G. VCS and package tools** (global options before subcommand)
| `git` | `-C -c --git-dir --work-tree --namespace --exec-path --super-prefix --config-env` then subcommand; `-c x` without `=` is a boolean, not text | Fig 357 KB: base for subcommand names; global options from registry |
|---|---|---|
| `gh`, `cargo`, `npm`, `pip`, `make`, `terraform`, `aws`, `gcloud`, `helm` | v1 = only the global value flags already in `GLOBAL_VALUE_FLAGS` so `args[0]` is the subcommand | from the registry, not Fig |

**H. System and process**
| `kill`, `pkill`, `systemctl`, `shutdown`, `reboot`, `crontab`, `iptables` | signal and target; unit action; schedule | Fig has `kill pkill systemctl crontab`: base; absent: `shutdown reboot iptables` |

Order of work: A, B, C first (they decide whether the inner command is found), then E and G (what the
policy cares about), then D, F, H. Everything not shipped is `no-spec`, so v1 is allowed to be small.

## 5. Open decisions for the owner

1. **Spec format.**
   - (a) Own TS data format, hand-written for the core, Fig only as an optional dev-time converter. **Recommended.** Trade-off: we write about 60 specs ourselves, but each is correct for GNU and carries wrapper meaning, order and abbreviation.
   - (b) Adopt Fig as the format. Trade-off: 739 specs on day one, but BSD-centric data (`rm` has no `--recursive`), no wrapper meaning, and foreign minified JS.
   - (c) Adopt Usage (KDL). Trade-off: closest to our needs, but a new parser dependency and still no `via` meaning.
2. **Fig licence mismatch before any import.** `LICENSE` is MIT, `package.json` says ISC.
   - (a) Convert nothing in v1, use Fig only to read names; no notice needed. **Recommended** with 1(a). Trade-off: no data reuse, nothing to attribute.
   - (b) Convert subcommand name lists for `git`, `docker`, `kubectl` only, keep the copyright line in the header and a THIRD_PARTY entry naming MIT. Trade-off: saves retyping about 500 KB of names, adds an attribution duty and a converter script.
   - (c) Convert all 739. Trade-off: most coverage, most wrong data to audit.
3. **Abbreviated long options in GNU specs** (`rm --recur`).
   - (a) On for `dialect:"gnu"`, off elsewhere and in no-spec mode. **Recommended.** Trade-off: needs the full long-name set per spec (so a spec missing `--recursive` mis-resolves or errors), but a policy cannot be bypassed by shortening.
   - (b) Off everywhere. Trade-off: simplest, but `rm --recur` stays an unknown raw name and a rule on `recursive` misses it.
4. **Unknown option in a known spec** (`sudo -Z make`).
   - (a) Keep it, certainty `opaque` before the command position and `dynamic` after, reason `unknown-option`. **Recommended.** Trade-off: policy must handle opaque, which is the safe side.
   - (b) Throw `SpecError`. Trade-off: loud, but one missing flag in our spec breaks the analysis of a whole script.
5. **Shell variant and zsh.**
   - (a) `shell` is a parameter (`bash` default); zsh is marked experimental because mvdan's `LangZsh` is incomplete; a construct it cannot parse throws `ParseError`, no bash fallback. **Recommended.** Trade-off: some real zsh scripts throw until mvdan catches up.
   - (b) Ship bash only in v1, no zsh. Trade-off: less to test, but the zsh rules in section 2 stay unused on this user's zsh tool shell.
   - (c) Auto-detect from shebang or text. Trade-off: convenient, but a wrong guess reads zsh as bash silently, the failure this design refuses.
