# Design

## Context

See proposal.md for the motivation. The state this design starts from:

- The repository holds a TypeScript package (`src/`, `tests/`, `dist/`) and a small Go program,
  `processor/`, that only serialises the parser's tree for it over WASM. Both are frozen and stay
  untouched until a later change deletes them.
- `go.mod` is at the root: module `github.com/Questi0nM4rk/shell-ast`, `go 1.26.0`,
  `mvdan.cc/sh/v3 v3.14.1`, and testify for the tests of `processor/`.
- qsm-stack at `951dea0` was tried on a scratch clone with Go only selected: commit and push go
  through its hooks, a third-party import in the library is refused, a failing test blocks the
  push. For an existing repository it writes the import allow-list but not the purity rules.
- Measured on a scratch program: the interpreter of `mvdan.cc/sh/v3/interp`, with a handler that
  records each command and one that refuses every file, gives the right executions for
  `X=rm; if true; then X=ls; fi; $X /tmp`, for a `false && X=...` list and for a `for` loop over
  literals. It gives wrong ones in four cases: it reads `HOME` from the process, it treats the
  output of `$(cat list)` as empty, it assumes `curl` succeeded, and it stops at the first refused
  file. The design below exists to close those four.

## Goals / Non-Goals

**Goals:**

- One package a Go consumer imports, with no logic anywhere else.
- A result that is a plain value: it marshals to JSON with no custom code, and the JSON is the
  contract of the binary.
- Every "not sure" has a code and a place.

**Non-Goals:**

- Speed work before a benchmark shows a need. One benchmark exists so a later change can be
  compared.
- A public tree of syntax nodes. The parser's tree stays an internal detail.
- Any shell other than `bash` and `posix`.

## Decisions

### Layout

```
shellast.go, types.go       package shellast: Analyze, Options, Execution, Reason, Spec
walk.go                     the text as executions in order, with spans and context
words.go, resolve.go        what the text fixes: one word, then the state between commands
argv.go                     one command's words against a spec: options, operands, subcommand
unwrap.go                   the nested command of a wrapper, and wrappers that split by own rules
specs.go                    the built-in specs, as Go values
cmd/shell-ast/              the binary; cmd/shell-ast/internal/kit/ is the qsm-stack kit
testdata/corpus.jsonl       text, options, expected analysis
testdata/words/             word splits recorded from real programs
testdata/fuzz/              seeds and saved crashers
```

One package. Only the names of the contract are exported; the rest is unexported, so it can change
without an API break. Changed while applying group 2: the first plan put each part in a package
under `internal/`. Those packages would need the public types (`Execution`, `Reason`, `Value`), and
the root package imports them, which is an import cycle. The way round it, public aliases to types
of an internal package, hides the types' own documentation and adds a package that exists only for
the cycle. The parts stay apart as files, and the corpus tests each through the one entry point.

### One pass with a known-state flag, not two analyses

`walk.go` visits the tree in the order the shell would run it. The state of `resolve.go` rides
along and holds what is known: the values of variables and a flag, "the state is known". Each
simple command is expanded with `mvdan.cc/sh/v3/expand` against that state, then handed to
`argv.go`.

The flag drops, with a reason at that place, at the first of: a command substitution whose command
is not a pure builtin, an exit status that `&&`, `||`, `if`, `while` or `until` depends on and that
comes from anything but `true`, `false`, `:` or a test on known values, a redirect from a file,
a read of standard input, a variable that was never assigned and not given, an assignment inside a
branch whose condition is not known. After the drop, a word that needs the lost knowledge is
`dynamic` and a program name that needs it is `opaque`. A later unconditional assignment of a
literal makes that one variable known again.

Alternative considered: run `interp` whole with recording handlers and trust its trace. Rejected by
the four measured failures in Context: an interpreter must pick a value where the text gives none,
and the contract forbids picking. `interp` is used only for what it does exactly: arithmetic and
the builtins `true`, `false`, `:`, `test` and `[` on known values. If that turns out to need less
than the package, the import goes and the two indirect modules with it; task 3.5 decides this by
measurement.

Loops are bounded by a step limit, 10 000 simple commands per call. Past it the remaining
executions carry `step-limit`.

### The environment comes from the options only

`Options.Vars` is the only source of a variable's starting value. The expansion is given an
environment built from it and nothing else, and a test sets `HOME` in the process and proves the
result does not change. Positional parameters and special parameters (`$?`, `$$`, `$!`, `$RANDOM`,
`$PWD`, `$SECONDS`) are never known.

### Specs are Go values, and JSON has the same shape

A `Spec` is a struct with JSON tags. The built-in set is a slice of literals in `specs.go`,
checked by the compiler. A caller's specs arrive as the same struct, from Go or from JSON read by
the binary. Validation is one function used for both, run once when the package's set is built
(a broken built-in fails the first test) and at each call for a caller's set. Alternative
considered: import the Fig completion specs. Rejected in the earlier draft by measurement: its `rm`
has no `--recursive` and no `--force`.

The 66 wrappers of `src/wrappers/registry.ts` are carried over by hand as specs, each with the
corpus rows that hold its behaviour today.

### Reasons are data on the execution

`Reason{Code, Span, Text, At, Index}`. `Code` is a typed string with a closed list:
`dynamic-word`, `dynamic-program`, `opaque-script`, `stdin-script`, `unknown-option`,
`ambiguous-abbrev`, `missing-value`, `no-spec`, `state-unknown`, `step-limit`. A `switch` over it
is checked by the `exhaustive` linter. Certainty is computed from the reasons, never set by hand:
the worst reason decides.

### Errors

One error type, `*Error`, with `Code` (`parse-syntax`, `parse-size`, `spec-invalid`,
`shell-unsupported`), `Line`, `Column`, `Path` and a message. The binary copies it into
`data.error`. No other error leaves the package; a panic from the parser on a strange input is a
bug that the fuzz target exists to find, and is not recovered.

### The binary

The kit under `cmd/shell-ast/internal/kit/` is taken from what `qsm-stack init` writes for a new
Go CLI and is this project's from then on. `main.go` declares `analyze` and `doctor`. `analyze`
reads standard input to the end, calls the package, prints the envelope. The human form is one
line per execution: certainty, program, options, operands, wrappers.

### Proof

- `testdata/corpus.jsonl` is the contract in rows. One test reads it against `Analyze`; a second
  builds the binary once and feeds every row through `analyze --json`, so the package and the
  binary cannot drift.
- Rows come from three places, and each row says which: a scenario of this spec; a row of
  `tests/fixtures/corpus.jsonl` and of the TypeScript tests, rewritten to the new shape; a split
  recorded from a real program (`tests/fixtures/env-split.jsonl` moves to `testdata/words/`).
- Two fuzz targets with seeds from the corpus: no input panics; and for every input that parses,
  each simple command of the text is covered by the span of some execution.
- One benchmark over the corpus.

### The stack

qsm-stack is set up as an existing repository with Go only, kinds `library` and `cli`, profile
`strict`. Added by hand to `.golangci.json`, because init does not write them for an existing
repository: `mvdan.cc/sh/v3` in the `library` allow-list, the `library-tests` rule with
`github.com/google/go-cmp`, the purity deny-list (`os`, `os/exec`, `net$`, `net/http`, `syscall`,
`unsafe`, `plugin`, `math/rand`) and the forbidigo patterns (`time.Now|Since|Until`, `panic`,
printing) for the library's non-test files. `processor/` is excluded from these rules by path and
named in a comment as belonging to the frozen package.

### What applying group 3 fixed

Measured or decided while the state was written. Each replaces the sentence above it that says
otherwise.

- **Knowledge is kept per variable, not as one flag.** A variable is known, or it is not. When a
  part of the text that may not run assigns it, or a loop whose runs the text does not fix, the
  variable stops being known and remembers where: that place becomes a `state-unknown` reason on
  every execution that needs the variable later. One flag for the whole text would make
  `X=a; make && Y=b; echo $X` dynamic, although nothing touched `X`.
- **`interp` is not imported.** `expand` does the expansion of words, and the status of `test` and
  `[` is a function of thirty lines for the forms the text can fix: one string, `-z`, `-n`, `=`,
  `==`, `!=`. `go list -deps .` shows `syntax`, `expand`, `pattern` and `fileutil` of
  `mvdan.cc/sh/v3` and no `golang.org/x` module. Arithmetic is not evaluated; a word with `$((…))`
  is dynamic.
- **`expand` reads only the environment it is given.** The test `TestEnvironmentIsNotRead` sets
  `HOME`, a plain variable and `IFS` in the process and gets a byte-identical result.
- **`true`, `false` and `:` are not executions.** They change nothing outside the shell, and a
  condition made of them is what the text fixes. Every other builtin is reported.
- **A branch the text fixes as not taken is not reported.** `true || rm x` reports nothing. This is
  the same rule that makes `if true; then X=ls; fi` exact.
- **A `while` or `until` body is reported once.** Its number of runs is not something the text
  fixes, also for `while true`. What the body assigns is not known inside it or after it. Only a
  `for` over a list the text fixes is followed item by item, and the step limit of 10 000
  executions applies there.
- **A pattern is not expanded.** A word with an unquoted `*`, `?` or closed `[` depends on the
  files of a directory, so it is dynamic. The same holds for an unquoted variable whose value
  holds one.
- **The second fuzz target checks invariants, not coverage.** "Every simple command is inside
  some execution" is false by the rule above about branches not taken. The target checks instead:
  two calls give the same result, a reason exists exactly when the execution is not exact, an
  execution invents no word, and only an opaque execution has no program. Its first run found a
  crash on `()0`, a function without a name; the input is kept under `testdata/fuzz/`.

### What applying groups 4 and 5 fixed

- **A wrapper is not an execution of its own.** `sudo rm x` reports `rm` with `sudo` in its
  wrapper list, and no execution for `sudo`. A wrapper is reported itself in three cases: it has
  no command (`sudo -l`), an option says it runs nothing (`env --version rm x`, `command -v rm`),
  or what it runs is not fixed, and then it is the opaque execution. `find` is the exception: it
  does work of its own, so it is reported beside the commands of its clauses.
- **An option table must be whole before a wrapper is seen through.** The TypeScript registry
  listed only the options that take a value and skipped every other one as a flag. That is a
  guess: an option it does not know may take the next word. Here an option the spec does not name
  makes the nested execution opaque, so a wrapper needs every option. The tables of `sudo`, `env`,
  `timeout`, `nice`, `nohup`, `stdbuf`, `setsid`, `chroot` and `xargs` are generated from their
  own `--help`. A short option that two options of one program share (`sudo -h` is help and host)
  is left out of both, because the text cannot tell which is meant.
- **What is carried from the registry of 66 wrappers.** Read in full: 17, the nine above, the
  shells `sh`, `bash`, `dash`, `ash`, and `eval`, `builtin`, `command`, `exec`. Reported as opaque
  whenever they appear, until their option tables are written: 38 (`unwrap_specs.go` lists them).
  Not carried as wrappers: 11. `time` is a clause of the grammar and is walked as one. `-`, `--`,
  `noglob`, `nocorrect` and `repeat` are zsh, which this change does not read. `npm`, `npx`,
  `pnpm`, `yarn` and `bunx` are ordinary programs without a spec: what a package script runs is
  not in the text, and `no-spec` already says the report is not exact.
- **A nested script is reported at the span of the word that held it.** Its own offsets mean
  nothing in the analysed text. The text of each reason is still the text inside the script.
- **A new shell starts with no known variable.** `X=1; sh -c 'echo $X'` reports `$X` as dynamic:
  whether `X` is exported is not something the text of the script fixes. `eval` runs in the shell
  of the text and sees its variables; when its script is not fixed, nothing is known afterwards.
- **`env -S` is split in Go by the rules recorded from GNU env 9.12.** The 37 recorded strings of
  `tests/fixtures/env-split.jsonl` are copied to `testdata/words/`, not moved: the frozen
  TypeScript test still reads the old path.
- **The specs of eleven GNU tools are generated from `--help`** by `tools/genspecs.py`, and for
  each tool the count of long options equals the count in the help text. `git` is written by hand.

### What applying group 6 fixed

- **One spec file, not several.** The kit's flags hold one value per name, so `--spec` names one
  JSON file with a list of specs. The delta spec of `cli` says so.
- **The binary cannot be given variables.** `Options.Vars` has no flag. The two corpus rows that
  give variables go through the package only; the other 96 go through the built binary and must
  match the package byte for byte.
- **The binary is built to `dist/shell-ast`.** `dist/` is ignored by git and also holds the
  tracked files of the TypeScript build; the binary is not tracked.
- **The kit has no import rule from `init` in an existing repository.** The `kit` rule (standard
  library only) and two exclusions for `cmd/` (a file the caller names, a subprocess in a test)
  are added to `.golangci.json` by hand. No suppression comment is used anywhere in the Go code.
- **Measured.** One call of the binary on `rm -rf build`: about 3 ms (10 calls in 33 ms). The
  binary is 5.6 MB. The benchmark over the corpus is in `fuzz_test.go`.

### What the review found

A strict review tried 168 texts against the bash manual and reported 23 places where the report
disagreed with the shell. Every one was reproduced with the binary before it was changed, and each
is now one or more rows of the corpus (ids `v-…` and `r-tilde-…`, 52 rows). The rule used for the
fixes: where the shell's behaviour is not modelled, the report says "not fixed" instead of
modelling it halfway.

| What was wrong | What holds now |
| --- | --- |
| A tilde that names a user was resolved from the machine's accounts, also when brace expansion or a default inside `${…}` uncovered it | Such a word is dynamic. Only a leading `~` or `~/` with `HOME` given is resolved |
| A word of a wrapper's own part that may expand to nothing (`env -u $N echo printf`) moved the command without notice | The nested execution is opaque |
| A function defined in a subshell, in a branch that may not run, or removed by `unset -f` was still called | Functions are part of the state: they follow subshells, a definition that may not have run makes a call opaque, `unset -f` removes it |
| `command`, `env` and the other wrappers called a function of the text | A wrapper runs a program. `command` and `builtin` run a builtin or a program |
| `env -S` read the words after the string before it split the string | The words take the place of the option and the whole line is read again, also for a second `-S` |
| `env -` and `env 'x-y=z' cmd` took the wrong word as the command | A lone dash and every `NAME=VALUE` word belong to env |
| A word of `find` the text does not fix could be `-exec` | It gives an opaque execution, unless it is one quoted word with nothing after it that could end a clause |
| `for X; do` dropped its body | Without `in` the loop runs over the positional parameters: the body is reported once, its variable unknown |
| A substitution was not reported after an unknown item of a `for` list, in a `case` pattern, in an array index | Substitutions are visited in every position that is evaluated |
| `xargs` with `--show-limits`, with no command, and before a wrapper without a command | The command still runs; the default is `echo`; the wrapper is opaque |
| `sudo -k cmd` reported no command | `-k` ends the run only without a command |
| A redirect on `:` or `true` left the status known | A command with a redirect has no fixed status |
| `set -o pipefail` and `shopt -s lastpipe` were ignored | After `set` or `shopt`, the status of a pipeline is unknown and what its last part assigns is unknown |
| A command named like an alias was looked up as a program | It is opaque |
| A loop with `break` ran once per item | A body that holds `break`, `continue`, `return` or `exit` is reported once, its assignments unknown |
| `${X:=v}` and arithmetic did not change the state | The variable is unknown from that word on |
| `local`, an assignment before a function call, and the substitutions of a call used the wrong scope | Locals and prefix assignments are restored after the call; the substitutions of a call are walked before its body |
| `read` without a name, `printf -v`, `declare -i`, `declare -n`, `cd` left stale values | Each makes what it writes unknown; a name reference makes every later assignment forget everything |
| An assignment before a word that expands to nothing was dropped; in POSIX also before a special builtin | It stays when every word expands to nothing and before a POSIX special builtin, and is unknown before a word that may expand to nothing |
| A changed or unknown `IFS` was treated as the default, and an empty field was lost | Once `IFS` is assigned, an unquoted expansion is dynamic |
| A backslash in an assignment, a quoted default and a quoted pattern were read wrong | Each makes the word dynamic |
| `${#X}` counted characters for a value with bytes outside ASCII | An expansion that does more than give the value is dynamic for such a value |
| A `+` ended a `find` clause anywhere; `xargs -i` without a value replaced nothing | A `+` ends a clause only after `{}`; `-i` without a value replaces `{}` |

Two things follow for the design. First, the corpus and the fuzz targets did not find any of
these: the fuzz checks invariants, not agreement with a shell. A row is only as good as the person
who thought of its text, so a review by a reader who tries to break the report stays part of every
change here. Second, several fixes trade precision for truth: `find "$D" -exec …`, a `for` with
`break`, and everything after `shopt` are now less exact than before. That is the intended
direction; a later change can model one of them when a real command needs it.

### What the second review found, and what changed in how the state is kept

The reviewer read the fixes of the first pass and tried 148 more texts. It reported 24 findings:
4 that the fixes had introduced, 17 that were near variants of first-pass findings, and 3 that the
first pass had missed. It also named 3 places where a fix had made a harmless command less certain
than needed. All 27 were reproduced and are closed; 39 rows of the corpus hold them (ids `w2-…`).

The variants had one cause. The first fixes listed, by name, the things that end what is known:
which words of a part are assignments, which builtins write which variable. Every list was a
little too short, and the reviewer found the next entry. Three mechanisms no longer use a list:

- **A part that may not run is compared, not scanned.** The part is walked from a copy of the
  state. Afterwards every variable and every function that is different from the copy is unknown.
  This covers what an assignment, `read`, `unset -f`, `cd` or anything else did, because it looks
  at the result and not at the words. Before, `if c; then unset -f f; fi; f` still called `f`.
- **A loop body is walked twice.** Once on trial, to learn what it changes, with its report
  thrown away; then for the report, from a state in which all of that is unknown. Before, a
  variable written late in the body was read as fixed at the top of the next run.
- **Assignments before a command are applied in order, in the state, where they hold.** Before a
  function, `eval` and a sourced file they hold while it runs and are restored after. Before a
  POSIX special builtin they are applied first and stay. Before, they were a separate table that
  `+=`, an earlier assignment of the same line and `eval` did not see.

The rest are single rules, each the conservative choice:

| Case | What holds now |
| --- | --- |
| A function called from `eval` or a nested script | Its body is walked in the text it was defined in; before, the offsets of one text were used on another and the call crashed |
| A tilde in any word that also holds an unquoted brace | The word is dynamic |
| Anything after `set` or `shopt` | The last part of a pipeline may change any variable; a word with a brace or with an operation inside `${…}` is dynamic |
| `find` | A test from a list of 43 takes the next word as its value. A test not in either list, before a start word, is opaque. A `+` ends a clause after `{}` however it is quoted. A word inside a clause that is not fixed, `"$@"`, and words added by `xargs` each give an opaque execution |
| `env` | Every word with `=` before the command is an assignment. Only the first `-S` is split |
| `alias` with a name the text does not fix | Every later command is opaque. `unalias` removes a name |
| `declare`, `export`, `local`, `readonly`, `typeset` | Reported as the builtins they are. An attribute stays with the variable, so a later plain assignment to it is unknown. A local is restored after the call only when its declaration ran; `-g` is not local |
| A builtin that writes to a name the text does not fix, to an indexed name, or while a name reference exists | Every variable is unknown |
| Arithmetic | A variable in it whose value is not a plain number may be an expression: every variable is unknown |
| A loop body with a quoted `break`, `command break`, `eval`, or a command whose name is not a plain word | Reported once, its changes unknown |
| A redirect word and a here-string | Their expansions change the state like any other word |
| `printf` | Its words are data; only the name after `-v` is written |

What this says about the method: two passes by a reader who tries to break the report found 47
mismatches that 150 rows and two fuzz targets had not. The corpus grows by what such a reader
finds, and it is not a substitute for one. A third pass is expected to find more, most likely in
the 17 wrappers read in full and in expansion forms that are still resolved (`${X%…}`, `${X/…}`,
slices) on ASCII values.

## Risks / Trade-offs

- **The known-state flag is the heart and the easiest place to be wrong in the unsafe direction.**
  A missed drop reports `exact` for something the text does not fix. Mitigation: every drop
  condition has a corpus row, and the second fuzz property compares against a reference that drops
  on everything (the flag never up): the real analysis may only be more certain where a row allows
  it.
- **`expand` may read more than the given environment** (the measured `HOME` leak came through
  `interp`; `expand` alone is unverified). Task 3.1 measures it first.
- **Hand-carried specs can be wrong.** A wrong value-taking flag on a wrapper hides the nested
  command. Mitigation: the corpus rows of today's registry come over with the specs, and an option
  the spec does not name before a nested command is `opaque`, not skipped.
- **One static result for a loop** that runs a different number of times at run time is not a
  risk here: a loop whose list or condition the text does not fix drops the flag.
- **A hook pays process start on every command.** Unmeasured. The benchmark and one timing of the
  binary on the corpus are reported at the end; no target is promised.
- **Two Go programs in one module** until the TypeScript tree is deleted: `go build ./...` reports
  one standing finding for `processor/`, which builds only for WASM. qsm-stack carries it as an
  old finding.
