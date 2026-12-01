# Proposal

## Why

A guard that reads a shell command as text is fooled by `sudo sh -c "rm -rf /"`, and today's
shell-ast answers that question through five separate TypeScript calls that leave option spellings
raw: a rule on `--force` does not see `-f` inside `-rf`, nor `--forc`. The logic also sits in
TypeScript on top of a Go parser compiled to WASM, so every consumer pays for a bundler and a
runtime shim to reach a Go library. The owner decided to rewrite shell-ast in Go around one call,
in this repository, now that qsm-stack can hold a Go project.

## What Changes

- A Go package `shellast` at the module root with one entry point, `Analyze(text, options)`, that
  returns every program a shell text would run: program, subcommand, options by canonical name,
  operands, raw words, wrappers, redirects, context, a certainty and the reasons for it.
- Every reason names its place: a code, the byte span, the text as written, and where in the
  execution it applies. All reasons are returned, in text order.
- Option spellings are resolved by a command spec per program: `-rf`, `-r -f`,
  `--recursive --force` and `--recur --forc` give the same options. One spec format serves wrappers
  and ordinary programs, built in or passed by the caller.
- A dry run inside the process resolves what the text itself fixes: variables, loops and constant
  conditions. It always runs. It starts no process, opens no file and reads no environment.
- A binary `shell-ast` with the verb `analyze`: shell text on stdin, one JSON envelope on stdout.
- The README opens with why the package exists and worked examples.
- **BREAKING** for the future, not in this change: the TypeScript package, the WASM build and the
  npm name are not carried over. No compatibility layer is written. They stay in the tree, frozen
  at `0.9.0-beta.0`, until hook-kit moves to the Go package; a later change deletes them.

Out of this change: allow or deny decisions, the meaning of a command ("`git push --force` is
dangerous"), running the text in a micro virtual machine (the next change, `run-in-mvm`), specs for programs
beyond the wrappers and the programs the conformance corpus names, and the deletion of the
TypeScript tree.

## Capabilities

### New Capabilities

- `analyze`: what one call reports for a shell text, how certain it is and why, and what it never
  does.
- `command-specs`: how a program's options, operands and nested command are described, and how the
  spellings of one option resolve to one name.
- `cli`: the `shell-ast` binary, its verbs, its output envelope and its errors.

### Modified Capabilities

None. This repository had no spec before this change.

## Impact

- New Go code at the module root, under `internal/` and under `cmd/shell-ast/`. `go.mod` keeps
  `mvdan.cc/sh/v3` as its one library dependency; the packages `expand` and `interp` of that module
  bring `golang.org/x/sys` and `golang.org/x/term` in as indirect modules.
- `processor/`, `src/`, `tests/`, `dist/` and `package.json` are not changed.
- qsm-stack is set up for Go only. Its hooks gate every commit and push of this change.
- hook-kit is not changed here. It keeps running on the TypeScript package until it is rewritten in
  Go against this one.

## Decisions taken as given

Stated by the owner in this thread: the intent and the "is / is not" table, `exact` for a value the
text fixes, reasons that name their place, no operating system sandbox inside shell-ast.

Relayed by the qsm-stack thread as the owner's decisions of 2026-12-01, and confirmed by the owner
in this thread: one repository, the dry run always on, no npm package or wrapper, hook-kit
rewritten in Go, zero backwards compatibility, and shell-ast carries its own error codes inside the
envelope's `data`.

## Decisions taken at their recommendation

The owner accepted each recommendation below "for now" on 2026-12-01. A different answer later
reopens the lines named.

1. **Shells.** Recommended: `bash` and `posix` in this change. `zsh` and `mksh` are refused with a
   usage error until a later change, because the dry run speaks bash only and a zsh text read as
   bash is the silent wrong reading this package exists to prevent. Other answer: parse `zsh`
   through the parser's zsh mode and report every execution as at most `dynamic`. Reopens: analyze
   "The shell is named", tasks 2.1 and 5.4.
2. **An unknown option of a known program.** Recommended: keep it, with reason `unknown-option`.
   Before the position of a nested command the execution is `opaque`, after it `dynamic`. Other
   answer: an error for the whole text. Reopens: command-specs "An option the spec does not name".
3. **Which programs get a spec now.** Recommended: the 66 wrappers of today's registry and the
   programs the conformance corpus names. Everything else is `no-spec`. Reopens: task group 4.
4. **Learning what a text does by running it.** Decided by the owner on 2026-12-01: it becomes a
   feature of shell-ast, an option of the analysis that runs the text inside a micro virtual
   machine and reports what it did, accepted as slow (a start of about one second is fine). It is
   a later change of this epic, `run-in-mvm`, with its own spec. A spike measured it on the
   owner's machine (task sa-mc8.6: start in about 200 to 290 ms, no network, a root that is not
   the user's, traps on paths). It waits for the release of libkrun 2.0, whose interface replaces
   the one the spike used. This change keeps the call pure and adds nothing for it.

## Critiques

**Devil's advocate**

- "A dry run by a real interpreter is a guess with extra steps: it assumes each command succeeds."
  Fixed in the spec: the first thing the text does not fix (an exit status that is used, the output
  of a command, a file, standard input, a variable not given) ends the known state, and everything
  after it is at most `dynamic` with a reason at that place.
- "Specs are per-tool meaning, which the project refused before." Fixed by the boundary in the
  spec: a spec says the shape of a command line, never what the command means. The wrapper registry
  is already such a table.
- "One change for a whole rewrite cannot be reviewed." Waived: the contract is one thing and the
  consumer needs all of it to move. The tasks are six groups that each end in working, pushed code,
  and the owner may stop after any group.

**Future archaeologist**

- "Why are there two Go programs in one module?" Fixed in the design: `processor/` belongs to the
  frozen TypeScript package and is deleted with it; it is excluded from the new import rules and
  named as such.
- "Why does `exact` exist next to `dynamic` when a variable was involved?" Fixed in the spec:
  certainty describes what the text fixes, not which syntax was used.
- "Where did the 1079 TypeScript tests go?" Fixed in the tasks: each behaviour they hold that this
  contract keeps becomes a corpus row; the count of rows carried and rows dropped is reported.

**Scope sniper**

- "Thirty tool specs are yak shaving." Fixed: only wrappers and the programs the corpus names.
- "A caller-supplied spec set is a feature nobody asked for today." Waived: hook-kit needs it for
  custom wrappers on day one, and it is the same code path as the built-in set.
- "mksh and zsh." Cut, see decision 1.
- "Running the text in a virtual machine." Moved to its own change, see decision 4.
