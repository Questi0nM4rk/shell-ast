# Tasks

Each group ends in code that builds, passes `qsm-stack check --at pre-push`, and is pushed. Each
line names its files and its proof.

## 1. The stack and the empty contract

- [x] 1.1 Run `qsm-stack init` as an existing repository, Go only, kinds `library` and `cli`,
      profile `strict`, hooks installed. Files: `.golangci.json`, `.qsm-stack/gates.json`,
      `.markdownlint-cli2.yaml`, `.yamllint.yaml`, `taplo.toml`. Proof: no existing file changes
      (checksums before and after), first `check` is `ok`.
- [x] 1.2 Add by hand to `.golangci.json`: `mvdan.cc/sh/v3` allowed in `library`, the
      `library-tests` rule with go-cmp, the purity deny-list and forbidigo patterns, the exclusion
      of `processor/`. Proof: a scratch file importing `os/exec`, one calling `time.Now` and a test
      importing testify are each one finding; all three removed again.
- [x] 1.3 `types.go`, `shellast.go`: the public types with JSON tags and `Analyze` returning
      `shell-unsupported` for every shell. `testdata/corpus.jsonl` with the scenario rows of the
      three specs, and the test that reads it, skipping rows by a `since` group number. Proof: the
      test runs, 0 rows active, the JSON of one hand-built `Execution` matches a golden line.

## 2. Plain commands

- [x] 2.1 `walk.go`: parse with the named shell, every simple command as an execution in
      text order with span and context, redirects as `io`, prefix assignments as `env`, errors
      `parse-syntax` and `parse-size`. Blocked by 1.3. Proof: corpus rows of analyze "One call
      reports every execution", "A text that cannot be read", "The shell is named".
- [x] 2.2 Words without state: a literal word is known, any expansion is `dynamic-word` or
      `dynamic-program` with its span and place. Proof: rows of "Certainty", "Every reason names
      its place", and `$CMD x` is `opaque`.
- [x] 2.3 Fuzz target one (no panic) with corpus seeds, and the benchmark. Proof:
      `go test -run '^$' -fuzz FuzzAnalyze -fuzztime 20000x .` ends clean; the benchmark prints.

## 3. What the text fixes

- [x] 3.1 Measure first: does `expand` with an environment built only from `Options.Vars` read
      anything else. Proof: a test that sets `HOME` and `PATH` in the process and gets the same
      result; the finding is written into design.md if it differs from the assumption.
- [x] 3.2 `resolve.go`: assignments, expansions of known values, brace expansion, the
      known-state flag and each of its drop conditions. Blocked by 2.2. Proof: rows of "What the
      text fixes is resolved" and "The call is pure".
- [x] 3.3 Loops over literal lists, constant conditions, the step limit. Proof: the `for` row, the
      `if true` row, the `while true` row.
- [x] 3.4 Fuzz target two, invariants (design.md says why not coverage): two calls give the same
      result, a reason exists exactly when the execution is not exact, an execution invents no
      word, only an opaque execution has no program. Proof: 100000 runs clean after the fix of
      the crash it found on `()0`.
- [x] 3.5 Decide by measurement whether `interp` is needed at all for `test` and arithmetic, or
      whether `expand` and a small evaluator cover the rows. Proof: `go list -deps .` before and
      after; the choice and the count of indirect modules written into design.md.

## 4. Specs and option names

- [x] 4.1 `Spec` and its validation, one function for built-in and caller's sets. Proof: rows of
      command-specs "A caller's spec" including the refused spec with its field path.
- [x] 4.2 `argv.go`: clusters, attached and separate values, long options with `=`, `--`,
      stop or permute by dialect, subcommands. Blocked by 4.1. Proof: rows of "Every spelling",
      "The end of options", "Subcommands".
- [x] 4.3 Prefixes for `gnu`, `no-spec`, `unknown-option`. Proof: rows of those three requirements.
- [x] 4.4 Specs for the programs the corpus names (`rm`, `git`, `curl`, and what the carried rows
      need). Proof: every corpus row that names a program without a wrapper is active and passes.

## 5. Wrappers

- [x] 5.1 `unwrap.go` with the five kinds of nested command; `sudo`, `env`, `sh -c`, `xargs`,
      `find -exec` first. Blocked by 4.2. Proof: rows of analyze "A wrapper is seen through" and
      "Nothing that can run is left out".
- [x] 5.2 The split of `env -S` by env's own rules, with `tests/fixtures/env-split.jsonl` moved to
      `testdata/words/env-split.jsonl` unchanged. Proof: all 37 recorded lines pass.
- [ ] 5.3 The remaining wrappers of `src/wrappers/registry.ts` as specs with whole option tables.
      Done: 17 of 66 are read in full. Open: 38 are reported as opaque whenever they appear
      (`opaqueWrappers` in `unwrap_specs.go`), which hides nothing and sees through nothing. Each
      needs its option table, from `--help` where it is a table and by hand where it is not, and
      rows. 11 are not carried; design.md says why. Proof when done: the list is empty.
- [x] 5.4 A shell reading its script from standard input at the end of a pipe: `stdin-script`.
      Proof: the `curl example.com | sh` row.

## 6. The binary and the front page

- [x] 6.1 `cmd/shell-ast` with the kit, `qsm.json`, verbs `analyze` and `doctor`, `--spec`.
      Blocked by 5.1. Proof: rows of the cli spec; `qsm-stack probe .` is `ok`.
- [x] 6.2 The second corpus test: build the binary once, feed every row through
      `analyze --json`, compare with the package's result. Proof: same count of rows as the
      package test, all pass.
- [x] 6.3 `README.md`: the section "Why it exists" first, then "What you get" with examples whose
      output is pasted from the binary, then the contract. The old content moves below under
      "The TypeScript package (frozen)". Proof: each example's command is run and its output
      matches the page.
- [x] 6.4 Report: benchmark numbers, the time of one `analyze` call of the binary, the corpus
      count, and what hook-kit needs to know to move.
