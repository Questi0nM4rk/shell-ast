# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Features

- **wrappers:** `xargs [opts] cmd` is a wrapper, so `find | xargs -0 -I{} rm {}` unwraps to `rm`; `env -S STR` / `--split-string` unwraps as a `wrapped-script`
- **wrappers:** `findExecCalls` returns every `-exec` / `-execdir` / `-ok` / `-okdir` clause of a `find` call as a synthetic CallExpr, for `resolveFlags` / `unwrapDeep`
- **flags:** Add `helm`, `pnpm`, `bun`, `pip`, `uv`, `yarn`, `az`, `glab`, `kustomize` and `ansible-playbook` to `GLOBAL_VALUE_FLAGS`, each flag read from the tool's docs (sources in `tests/global-flags-more-tools.test.ts`). Plain `ansible` is not covered: only the `ansible-playbook` synopsis was verified
- **api:** Export `GLOBAL_VALUE_FLAGS` and every AST node type (`LitNode`, `BinaryCmd`, `ParamExp`, ...) from the package entry

### Bug Fixes

- **parse:** A line continuation between `$` and `(` / `{` (`echo $\<newline>(true)`) parses. mvdan/sh rejects it, bash accepts it; on that syntax error `parse` retries with the continuation moved behind the bracket (same length and line count). Before, `bash -c 'rm -rf /x; echo $\<newline>(true)'`, `… | bash` and `bash <<< '…'` left the inner script unparsed with no marker, so `rm` was never reached
- **stdin:** `findStdinScriptsParsed` follows stdin into a script that a fed call runs: `bash -c 'sh' <<< 'rm -rf /x'`, `echo … | bash -c 'exec sh'`, `echo … | timeout 5 bash -c 'sh'`, `echo … | env -S 'sh -s'` report the inner `sh` (DYNAMIC unless the script is one statement). The sync `findStdinScripts` does not parse, so it still stops at the `-c` shell
- **alias:** New `findAliasUses(ast)` returns each call that an `alias` defined on an earlier line rewrites (`alias r='rm -rf'` then `r /tmp/x`), with the alias body as `script` (DYNAMIC for `alias r=$X`). A call on the definition's own line, one before it, or after `unalias` is not a use. Alias chains (`alias s=r`) are not followed
- **wrappers:** `npx` / `bunx`, `npm exec` / `npm x`, `pnpm exec` / `pnpm dlx` and `yarn exec` / `yarn dlx` are command introducers (`npx rm -rf x` unwraps to `rm`; `npx -c STR` and `npm exec -c STR` are scripts, `pnpm exec -c` makes the words a script). Other subcommands (`npm install`) stay `plain`, through the new `subcommands` field of the wrapper schema
- **wrappers:** `ssh [opts] HOST COMMAND…` is a `wrapped-script` of the joined remote words; `ssh HOST` alone stays `plain`. `ssh -o ProxyCommand=…` / `-oLocalCommand=…` / `KnownHostsCommand` (local shell commands) are `wrapped-opaque`. An option after HOST (`ssh host -t rm x`) is not skipped
- **wrappers:** `parallel [opts] COMMAND ::: INPUTS` is a `wrapped-script` of its command words. Commands that come from `:::` inputs or stdin are not seen
- **wrappers:** An interpreter given an inline program is `wrapped-opaque` (`dynamic-script`): `python -c`, `perl -e` / `-E` / `-lne`, `node -e` / `-p`, `ruby -e`, `php -r`, `lua -e`, and `awk` programs that call `system(` or pipe (`|`). This marks the shape instead of parsing another language; `python x.py` and `awk '{print $1}'` stay `plain`. `isShellInterpreter` is true for them

- **wrappers:** A shell or `source` / `.` whose script file is a non-zero descriptor path (`bash /dev/fd/3 3<<< 'rm -rf /x'`, `bash /proc/self/fd/63`, `. /dev/fd/9` after `exec 9<<< …`, `bash /dev/fd/3 3< <(…)`) is `wrapped-opaque` with reason `dynamic-script`, in every nesting (`sudo`, groups, functions, `bash -c`). Before, the chain ended at the fd path with no marker, and the herestring body was reachable from no helper
- **stdin:** `make -f -`, `make -f /dev/stdin` and `make --file=-` read their makefile from stdin, so `findStdinScripts` reports them with `shell: "make"` and a `DYNAMIC` script (a makefile is not shell text, so it is never offered as a literal script). Before, `printf 'all:\n\trm -rf x\n' | make -f -` showed nothing but a `printf` argument
- **flags:** A value flag glued to its value (`git -C/tmp`, `git -C$DIR`, `git -C"$X"`, `make -j4`) resolves like the spaced form; a dynamic `--git-dir=$G` keeps its flag. Closes a silent bypass where `git -C$DIR worktree add` moved the subcommand to `args[1]`
- **wrappers:** Wrappers are looked up by basename, so `/usr/bin/sudo rm -rf /`, `/bin/bash -c "rm -rf /"`, `/usr/bin/xargs rm` and `./env rm` unwrap like the bare name. Before, only the literal name matched: a wrapper called by path came back `plain`, while `sudo /usr/bin/env rm` unwrapped. The `wrapped` layer keeps the path as written in `wrapper` / `cmd`
- **wrappers:** Short-flag clusters are read letter by letter. `bash -lc`, `bash -ec`, `sh -xc` and `su -lc` surface their script, `sh -c"..."` / `su -c"..."` keep a glued script, and a cluster ending in a value flag (`sudo -Eu root rm`, `doas -nu root rm`, `env -iC /tmp rm`, `xargs -0n 1 rm`) consumes its value instead of taking it as the inner command. `exec -a NAME cmd` skips NAME, and `builtin` is a wrapper, so `builtin eval "..."` reaches the script
- **flags:** A command named like an `Object.prototype` member (`toString`, `constructor`, `__proto__`) no longer throws in `resolveFlags` or `unwrapCall`; the wrapper and value-flag tables are read by own key
- **flags:** A value flag glued to an empty quoted suffix (`git -C"" status`) takes the empty value, so `status` stays in `args`; before it was swallowed as the flag's value
- **walk:** `walk`, `findCalls` and `findCmdSubstitutions` descend into parameter expansions (`${x:-$(cmd)}`, `${x:0:$(cmd)}`, `${x#$(cmd)}`, `${x/a/$(cmd)}`, `${y[$(cmd)]}`), arithmetic expansions (`$(( $(cmd) ))`, `$[ ... ]`), assignment subscripts (`a[$(cmd)]=1`) and C-style `for` headers. Before, these were leaf nodes, so a command substitution inside them was never reached
- **flags:** Bash brace expansion is written out before a call is resolved: `{rm,-rf,/tmp/x}` resolves to `rm -rf /tmp/x`, `{r,}m -rf x` to `rm m -rf x`, `rm -{r,}f x` to the flags `-r`, `-f` and `x` as the arg. Lists, nesting, products and `{a..e}` / `{1..10..2}` / `{01..10}` ranges are covered; quoted, escaped, `{}` and single-element braces stay as written. A brace word with an expansion in it (`{$x,b}`) or more than 256 results is `DYNAMIC`, and `wordToLit` returns null for any brace-shaped word instead of the raw text. `findStdinScripts` therefore reports `echo x | {bash,-s}`, `{bash,-s} <<< x` and `curl u | {sh,-s}`
- **wrappers:** A command name that is not a literal (`X=sh; $X -c 'rm -rf /'`, `c=rm; $c -rf /`, `$(echo rm) -rf /`) is `wrapped-opaque` with reason `dynamic-command` and the name's source text as `wrapper`. Before, `unwrapCall` returned null (documented for assignment-only statements) and `unwrapDeepParsed` returned `[]`, so a consumer that skips null saw nothing
- **stdin:** `findStdinScripts` follows the pipe or redirect into a group, subshell or compound command: `echo x | { bash; }`, `echo x | (bash)`, `curl u | if true; then sh; fi`, `echo x | while read l; do bash; done`, `{ bash; } <<< x`. The text is literal when one statement takes it as is and `DYNAMIC` (with the `producer`) otherwise, since an earlier command may have read part of it. A shell in a `coproc` is reported as a `redirect` source, `DYNAMIC`. `source /dev/stdin` and `. /dev/stdin` count as shells that read stdin
- **wrappers:** `source` and `.` are wrappers, as `bash FILE` is: `source /tmp/evil.sh` is `wrapped` with the file as `cmd`, `source <(…)` and `source $F` are `wrapped-opaque`, and `isShellInterpreter` is true for both. Before, they were plain calls with no marker
- **wrappers:** `sudo -s`, `-i`, `--shell` and `--login` hand their words to a shell, so `sudo -s 'rm -rf /x'` and `sudo -i rm -rf /x` are `wrapped-script`. Before, the whole string came back as the inner command name (`sudo -iu root rm` is now a script too, which it is)
- **wrappers:** `runuser -l root -c '…'` and `runuser -m root -c '…'` take the user as a positional, like `su`, so the `-c` script surfaces; `-u root` still supplies the user as a flag
- **wrappers:** Shell options that take a value are skipped (`bash -o pipefail -c`, `bash -e -o errexit -c`, `sh -o noclobber -c`, `zsh -o …`, `ksh -o vi -c`, `bash -O extglob -c`, `--rcfile F -c`, `--init-file F -c`), and `+x` / `+e` are flags. A `-c` script behind them is no longer taken for the option's value. After a shell's `-c`, a lone `--` ends the options (`sh -c -- 'rm -rf /x'`)
- **wrappers:** `script -c CMD` / `--command CMD` (util-linux) is a wrapper whose CMD is a script; `busybox APPLET …` is a command-introducer (`busybox rm -rf /` is `wrapped` rm, `busybox sh -c '…'` reaches the script)
- **wrappers:** `xargs` with a replacement string (`-I{}`, `-I %`, `-i`, `--replace`, `-J`) marks an inner word that holds it `DYNAMIC` when it is the command name or an argument of an inner wrapper, so `xargs -I{} sh -c '{}'` is `wrapped-opaque` (`dynamic-script`) instead of a script named `{}`. `xargs -I{} rm {}` keeps `{}` in its `args`
- **docs:** `docs/CAPABILITIES.md` names the unknown-introducer class left to the consumer (`python -c`, `perl -e`, `node -e`, `ssh host CMD`, `docker exec`, `kubectl exec`, `parallel`, `npx`, `make -f`, …); `busybox` is no longer a gap
- **flags:** A command name with an unquoted glob (`/bin/[r]m`, `/bin/r?`, `/bin/r*`) is not a literal: `resolveFlags` returns null, so `unwrapCall` marks it `wrapped-opaque` (`dynamic-command`), also inside `sudo` and `find -exec`. Before it was a plain `/bin/[r]m` no consumer could match against `rm`. A lone `[` (the test command) and quoted or escaped names stay literal
- **stdin:** `bash /dev/stdin`, `sh /dev/fd/0` and `bash /proc/self/fd/0` read their script from stdin, so `findStdinScripts` follows a pipe or redirect into them, as it already did for `source /dev/stdin`
- **stdin:** A pipe or redirect into a call of a function defined in the same file is followed into the body (`f(){ sh; }; echo x | f`, `f <<< x`); the text is literal when the body is one statement, `DYNAMIC` otherwise. A recursive function ends the walk. `echo x | { true && bash; }` is followed through `&&` / `||` too, as `DYNAMIC`
- **stdin:** `exec 0<<< x`, `exec 0< <(…)` and `exec < f` (a bare `exec` with a stdin redirect) feed every later stdin-reading shell: reported as a `redirect` source with `DYNAMIC` script. `exec 0<&-` ends it
- **stdin:** Output written to a process substitution that runs a shell is followed: `echo x > >(sh)` (literal text, `producer` set) and `echo x | tee >(sh) >/dev/null` (the pipe's text). Other writers and `&>` are `DYNAMIC`; an input substitution `<(sh)` is not a sink
- **stdin:** `sudo -s` / `sudo -i` with no command are root shells reading stdin, so `findStdinScripts` reports `echo x | sudo -s` and `sudo -s <<< x` with `shell: "sudo"`. `at` and `batch` read a job script from stdin and are reported the same way unless `-f`, `-l`, `-r`, `-d`, `-c` or `-V` is given
- **wrappers:** `su --command='…'`, `su --command '…'` and `runuser --command='…'` carry the script like `-c`: `wrapped-script`. Before the script sat unmarked in a plain `su` call, or the whole string became the inner command name for the space form
- **wrappers:** `vim`, `vi`, `nvim`, `view`, `ex`, `gvim` (`-c`, `--cmd`, `+CMD`), `gdb` (`-ex`, `-x`, `--eval-command`, …) and `fish` (`-C`, `--init-command`) run code in a language we do not parse, so such a call is `wrapped-opaque` with reason `dynamic-script`, and `isShellInterpreter` is true for them. `vim notes.txt` stays `plain`. Not covered: `gdb --args rm …`, `bwrap --bind / / rm …` (an option with two values needs a schema field we do not have)
- **wrappers:** `env -S bash -c 'rm -rf /x'` reaches the `rm`: the words after the `-S` string are appended to the split argv, so `unwrapDeepParsed` and `unwrapCallParsed` parse `bash -c 'rm -rf /x'` for `innerAst` (each trailing word single-quoted, a dynamic one as `"$_"`, which is then `wrapped-opaque`). `script` and `args` of the layer are unchanged
- **wrappers:** `fish` is a shell: `fish -c`, `-ic` and `--command=` give a `wrapped-script`, `echo x | fish` is a stdin script, and `isShellInterpreter("fish")` is true. `findStdinScripts` reads the value options of the shell's own schema instead of a bash-only list
- **wrappers:** `time -- cmd` unwraps (`--` is a wrapper layer, as the parser hands it over as the command name), so `time -- bash -c '…'` reaches the script
- **wrappers:** `trap [--] ACTION SIGNAL…` is a script wrapper: the action is shell code run on the signal, `wrapped-script` with an `innerAst`, opaque when dynamic; `trap -p` / `trap -l` stay `plain`. `trap - EXIT` reports the signal name as a script, an over-approximation
- **wrappers:** `unbuffer`, `chronic`, `eatmydata`, `fakeroot` and `valgrind` introduce a command, so `unbuffer rm -rf /x` unwraps to `rm`

## [0.8.1-beta.0] - 2026-10-12

### Features

- **flags:** Bash quote removal for backslashes in unquoted and double-quoted words: `r\m` and `\rm` resolve to `rm`; single quotes keep the backslash; words with expansions stay DYNAMIC
- **wrappers:** Add the `command` builtin (`command [-p] cmd args` is wrapped; `command -v` / `-V` are lookups and stay plain)
- **docs:** Document `resolvedCmd` as the basename helper next to the `cmd as written` contract

### Changed

- `wordToLit`, `resolveFlags` and the `wrapperResolver` input now see `\mise` as `mise`; before, the backslash stayed in the value

## [0.8.0] - 2026-06-05

### Features

- **wrappers:** Export isShellInterpreter predicate (closes #12)
- **wrappers:** Add reason discriminator to wrapped-opaque variant
- **wrappers:** Cover env/timeout/nice/nohup command-introducers
- **flags:** Add aws/gcloud/terraform/npm/cargo/gh to GLOBAL_VALUE_FLAGS

### Bug Fixes

- **docs:** Reconcile TypeScript test count to live 351

### Refactor

- **wrappers:** Generalize positionalUser to leadingPositionals

### Documentation

- **claude:** Apply v0.7.0 ideology — plan-doc hygiene checklist, BUG-008 postmortem references
- Clean hero snippet, relabel 0.4.0 link
- **bugs:** Reconcile statuses, fix issue link, retitle log
- **audit:** Mark AUDIT.md historical
- Add SECURITY.md
- **changelog:** Regenerate Unreleased from this branch's commits
- Move resolved v0.4.0 audit into docs/decisions/
- Add CAPABILITIES.md — static over-approximation contract
- **bugs:** Mark BUG-001 FIXED + reconcile all statuses for 1.0 readiness

### Testing

- Add doc-count drift guard

### Security

- Add git-cliff config + generated CHANGELOG

### Chore

- **pkg:** Order exports conditions types-first
- **ts:** Fold scripts into root typecheck (LSP-correct)
- Remove cc-review workflows

## [0.7.0] - 2026-05-18

### Documentation

- Cross-reference v0.6.0 in CLAUDE.md + README; refresh module layout

## [0.6.0] - 2026-05-17

### Documentation

- Add CLAUDE.md + docs/IDEOLOGY.md (ecosystem framing)

## [0.5.0] - 2026-05-16

### Features

- **0.5.0:** Query helpers, flagValues, pluggable globalFlags, basename match

## [0.4.0] - 2026-05-16

### Features

- **0.4.0:** Per-tool global value-flag tables — closes BUG-000

## [0.3.2] - 2026-05-14

### Bug Fixes

- **release:** 0.3.2 — drop sideEffects:false; ship working bundle

## [0.3.1] - 2026-05-14

### Documentation

- Add v0.3.0 migration guide for consuming agents
- Modern OSS-shaped README + add LICENSE

## [0.3.0] - 2026-05-13

### Features

- [**breaking**] V0.3.0 — discriminated UnwrappedCall + effects + typed errors

## [0.2.1] - 2026-05-11

### Bug Fixes

- Re-anchor wasm path (closes #5)

## [0.2.0] - 2026-05-11

### Features

- Implement full shell-ast package (M1–M6)
- Codebase audit close (v0.2.0)

### Documentation

- Add specs, project scaffolding, and all research
- Simplify pass + factual corrections + new README
- Simplify, factual corrections, and new README

### Chore

- Initialize repository
- Add prepublishOnly, semantic export, .npmignore
- Rename package to @qs_m4rk/shell-ast (name was taken)
- Fix scope to @questi0nm4rk/shell-ast
- Add cc-review bot integration
- Grant WebSearch + WebFetch to cc-review workflow

