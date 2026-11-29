# shell-ast capabilities and limits

> Status: Reference — what shell-ast can and cannot see.

shell-ast is a **static, pre-execution parser**. It tells you the commands and structure a shell string *could* produce;
it does not tell you what will happen when you run it.

---

## 1. The contract: static over-approximation

shell-ast runs **before execution** — the archetypal consumer is a `PreToolUse` guard that must approve or deny a command
before the shell ever sees it.

What the library returns is an over-approximation: it reports every command that *could* run, never a runtime-accurate
execution tree. The two are not the same.

An accurate execution tree is only obtainable by **running the command** under a tracer:

- `strace -f -e trace=execve` / `execsnoop` (eBPF) — syscall-level ground truth
- `bash -x` — shell traces what it actually evaluates
- `auditd` + `execve` rules — kernel audit log

Why static is fundamentally limited: command resolution depends on `$PATH` at the moment of execution, function and alias
shadowing that exists only in the calling shell's environment, `eval` and `$(…)` whose contents are opaque until they run,
and shell itself is Turing-complete. Deciding statically whether an arbitrary command reaches a given execution path is
undecidable in the general case.

That is not a library bug. It is the nature of parsing shell. The design response is to be **explicit about what is
unresolvable** — `DYNAMIC` sentinels, `wrapped-opaque` variants — so consumers can apply a conservative policy
(treat unknowns as suspicious) rather than silently missing them.

---

## 2. What shell-ast sees

These are the things shell-ast can surface from a parsed string:

- **Commands, flags, and positional args** — every `CallExpr` with `cmd`, `flags`, `args`
  (`ResolvedArg[]` — either a literal string or the `DYNAMIC` sentinel).
- **Value-flag-resolved positionals** — `resolveFlags(call)` / `unwrapCall(call)` apply `GLOBAL_VALUE_FLAGS` (see §7)
  so that `git -C /tmp status` yields `args: ["status"]` rather than `args: ["/tmp", "status"]`.
- **Redirects** — `findRedirects(ast)` returns every `Redirect` node with its operator
  (`>`, `>>`, `<`, `<<`, `<<<`, `<>`, `>&`, `&>`, `&>>`, …) and the target word.
- **Pipelines** — `BinaryCmd` nodes with `op: "|"` or `op: "|&"`; `effectsOf(node)` returns `"pipe"`.
- **Subshells** — `(cmd)` blocks appear as `Subshell` nodes.
- **Command substitutions as opaque shapes** — `$(…)` and `` `…` `` appear as `CmdSubst` nodes.
  The structure is present; the runtime value is not.
- **Wrapper unwrap** — `unwrapCall(call)` peels one layer of a recognized wrapper (see §6).
  `unwrapDeep` / `unwrapDeepParsed` walk chains.
- **Env-prefix assignments** — `FOO=bar cmd` exposes the `Assign` nodes on the `CallExpr`;
  `effectOf(call)` returns `"env-prefix"`.
- **Here-docs and here-strings** — `<<EOF … EOF` and `<<<value` appear as `Redirect` nodes
  with ops `"<<"` / `"<<-"` / `"<<<"`.
- **Operator effects** — `effectOf(node)` / `effectsOf(node)` classify 13 structural kinds
  (`exec`, `pipe`, `fs-write`, `fs-read`, `fs-rw`, `fd-dup`, `subshell`, `fork-detach`,
  `capture-exec`, `compound-fs-read`, `compound-fs-write`, `env-write`, `env-prefix`)
  from operator enums alone — no command-name knowledge required.

---

## 3. What shell-ast cannot see

Each limitation comes with the API output so consumers know exactly what they will receive.

### 3.1 Runtime variable values

```ts
const ast = await parse("rm $TARGET");
const call = findCalls(ast)[0]!;
const r = resolveFlags(call);
// r.args === [DYNAMIC]      ← the symbol, not the string "$TARGET"
// isDynamic(r.args[0])  === true
// isResolved(r.args[0]) === false
```

`$TARGET` is opaque until the shell expands it at runtime. The `DYNAMIC` sentinel is a unique symbol
(`Symbol("shell-ast.DYNAMIC")`), not the string `"<dynamic>"`.

### 3.2 Command-substitution results

```ts
const ast = await parse("CMD=$(which python); $CMD --version");
// findCalls returns two CallExprs:
//   CallExpr 1: cmd="which", args=["python"]  ← the inner sub's call
//   CallExpr 2: args=[DYNAMIC]                ← $CMD — value not known
```

`$(which python)` produces a `CmdSubst` node. The call inside it (`which python`) is visible as a `CallExpr`;
the string it would produce at runtime is not. Any subsequent use of the captured value is `DYNAMIC`.

### 3.3 Aliases

```ts
// shell session has: alias rm='rm -i'
const ast = await parse("rm /etc/passwd");
const r = resolveFlags(findCalls(ast)[0]!);
// r.cmd   === "rm"
// r.flags === []            ← -i is NOT here; aliases expand at runtime
```

The parser sees `rm` as written. Alias expansion happens in the calling shell at runtime; it is not part of the syntax tree.

### 3.4 Function vs binary

```ts
// shell session has: function deploy() { kubectl apply -f prod.yaml; }
const ast = await parse("deploy");
const r = resolveFlags(findCalls(ast)[0]!);
// r.cmd === "deploy"        ← indistinguishable from a binary named "deploy"
```

A `CallExpr` to a user-defined function looks identical to one for an external binary. The distinction is only
resolvable at runtime when the shell looks up `$PATH` and the function table.

### 3.5 Conditional reachability

```ts
const ast = await parse('[ -n "$x" ] && rm -rf /');
// findCalls returns two calls: "[" (the test) and "rm"
// Whether rm actually executes depends on the runtime value of $x.
```

`rm` is statically visible. Whether it runs is not. The library reports all reachable `CallExpr` nodes — consumers
apply their own conditional-reachability policy.

### 3.6 `eval` / `-c` of a non-literal

```ts
const ast = await parse('bash -c "$CMD"');
const u = unwrapCall(findCalls(ast)[0]!);
// u.kind   === "wrapped-opaque"
// u.reason === "dynamic-script"
// u.wrapper === "bash"
```

When the script body is a variable or substitution, the inner commands are unknowable statically. The library returns
`wrapped-opaque` with `reason: "dynamic-script"` so consumers still see the wrapper identity (escalation signal)
without fabricating inner commands that don't exist yet.

---

## 4. Where wrapper unwrap stops

`unwrapCall` returns one of four variants. Three of them are terminal — the chain cannot continue from them without
more information.

### `wrapped-opaque` — three `reason` values

| `reason` | What happened | Example |
|---|---|---|
| `"dynamic-script"` | Shell / eval given a non-literal body | `bash -c "$CMD"`, `eval $SCRIPT` |
| `"dynamic-command"` | Non-script wrapper given a non-literal inner command | `sudo $CMD`, `env $CMD` |
| `"missing-script"` | Shell `-c` flag present but no body at all | `bash -c` |

All three produce `{ kind: "wrapped-opaque", wrapper, reason, flags, args, raw }`. The `reason` field lets consumers
decide escalation policy without re-deriving the cause.

### `wrapped-script` with a literal script

`bash -c "rm -rf /"` produces `{ kind: "wrapped-script", wrapper: "bash", script: "rm -rf /" }`. The script string is
present. Re-parse it with `parse(u.script)` or use `unwrapCallParsed(call)` to receive the `innerAst` pre-populated.
The sync walker `unwrapDeep` stops at this variant — it cannot re-parse without `await`. Use `unwrapDeepParsed` to
continue past `wrapped-script` layers.

### Chain depth cap

`unwrapDeep` and `unwrapDeepParsed` have an internal `MAX_CHAIN_DEPTH = 100` runaway guard. Chains beyond that are
truncated (the partial chain is returned). Realistic inputs are never truncated; this guard exists against pathological
inputs like `sudo sudo sudo … cmd` with N large. Consumers that have their own policy (e.g. hook-kit caps chains at 5)
should check `chain.length` on the returned array.

### Gaps the unwrap does not see

A command the registry does not list returns `plain`: the inner command sits in `args`, with no marker that a command ran
inside it. A command a consumer added of their own is such a command. For example, `rtk rm -rf /` gives `plain` with
`args: ["rm", "/"]`. Add one per call with `UnwrapOptions.wrapperResolver` (section 7).

The same holds, by design, for tools that run a command given as a string in their own language or on another
machine: `python -c`, `perl -e`, `node -e`, `ruby -e`, `awk 'BEGIN{system(...)}'`, `ssh host CMD`, `docker exec C CMD`,
`kubectl exec POD -- CMD`, `parallel 'CMD {}'`, `npx` / `bunx` / `npm exec -- CMD`, and `make -f FILE` (the Makefile is
never read). Per-tool semantics belong to the consumer (hook-kit), so these come back `plain` with the string in `args`.
A consumer that must stop them checks the command name; `git -c alias.x='!rm'`, `git --exec-path` and `make -f` are
reachable through `resolveFlags(call).flagValues`.

Known gaps inside the introducers that are in the registry (section 6): `torsocks on|off|show|sh` are modes, not
commands, so `torsocks on` reads as a wrapped command named `on`; `strace` and `unshare`/`nsenter` take only the long
value options the registry lists in the space form (the `=` form always works); `nsenter -S`/`-G` take a value glued
only (`-S0`, `--setuid=0`), as getopt does for an optional argument.

A script fed on stdin is not an unwrap result: `echo "rm -rf /" | sh` and `bash <<< "rm -rf /"` give a `plain` `sh`
or `bash` with no args, because the script is not an argument of the shell. It sits on the pipe or on the shell's
redirect, so `findStdinScripts(ast)` reads it from there and returns one `StdinScript` per shell that reads stdin:
`{ source, shellCall, shell, script, producer?, innerAst? }`.

- `source` is `"pipe"`, `"herestring"` (`<<<`), `"heredoc"` (`<<`, `<<-`) or `"redirect"` (`bash < f`, always DYNAMIC).
- `script` is the text when the source holds it literally: `echo` / `printf` (no `%`) / `cat <<'EOF'` into a pipe, a
  here-string, a here-document with a quoted delimiter or no expansion (`<<-` has its tabs stripped). Everything else
  is `DYNAMIC`: `cat f | bash`, `curl u | bash`, `echo $X | sh`, `bash < f`, a here-document with `$X`. For a pipe,
  `producer` is the writing call, so a consumer can see the `curl` behind a DYNAMIC script and decide.
- `findStdinScriptsParsed(ast)` also sets `innerAst` for a literal script that parses; `findCalls(innerAst)` then lists
  what the shell will run. A syntax error leaves `innerAst` unset.
- The shell may sit behind wrappers (`sudo -u root bash`, `env sh`, `/bin/sh`); `shellCall` is the call as written.
  It reads stdin when it has no script file and no `-c`, or when `-s` precedes the positionals (`bash -s -- a b`).
  `bash x.sh` and `bash -c …` are not reported. A redirect on the shell beats the pipe, as in the shell.
- The pipe or redirect also reaches a shell inside a group, subshell or compound: `echo x | { bash; }`, `(bash)`,
  `{ bash; } <<< x`, `if … then bash; fi`, `while read l; do bash; done`, and a shell in a `coproc`. The text stays
  literal only when one statement takes it as is (`{ bash; }`, `(bash)`); in an `if`, loop, `case` or a group with
  several statements an earlier command may have read part of it, so `script` is `DYNAMIC` with the `producer`. A coproc
  shell is `source: "redirect"`, `DYNAMIC`.
- `source /dev/stdin` and `. /dev/stdin` count as a shell that reads stdin; `shell` is `source` or `.`.
- Not covered: a stdin script of a shell the registry does not list (`fish`), and `xargs sh`.

---

## 5. Where wrapper unwrap also stops (structural, not opaque)

`unwrapDeep` continues when the current `wrapped` layer's inner command matches either a built-in wrapper or the
per-call `wrapperResolver`. For `sudo rm`, the inner `rm` is `plain` — the chain returns
`[wrapped(sudo, cmd:rm)]` because `plain(rm)` adds no new information that `wrapped` doesn't already expose. For
`sudo bash`, the inner `bash` is a built-in wrapper, so the chain continues to `wrapped-script` or
`wrapped-opaque`.

---

## 6. Wrapper coverage

**Lookup is by basename** (since 0.9.0-beta.0): `/usr/bin/sudo rm`, `/bin/bash -c "…"` and `./env rm` unwrap exactly like `sudo rm`, `bash -c "…"` and `env rm`, through `unwrapCall`, `unwrapCallParsed`, `unwrapDeep` and `unwrapDeepParsed`. The path stays as written in `wrapper` / `cmd`; only the registry lookup normalizes it.

All 47 recognized wrappers fall into three categories. `isShellInterpreter(name)` returns true for wrappers that carry
a **script payload** (a `-c`-style flag or positional script args). It returns false for everything else — including
privilege escalators and command-introducers. Basename-normalized: `isShellInterpreter("/usr/bin/bash") === true`.

| Category | Wrappers | `isShellInterpreter` |
|---|---|---|
| Privilege escalators | `sudo`, `doas`, `run0`, `pkexec`, `gosu`, `setpriv` | `false` |
| Shell interpreters | `bash`, `sh`, `zsh`, `dash`, `ash`, `ksh`, `mksh`, `eval`, `su`, `runuser`, `flock`, `watch`, `sg`, `source`, `.`, `script` | `true` |
| Command-introducers | `env`, `timeout`, `nice`, `nohup`, `command`, `exec`, `xargs`, `setsid`, `stdbuf`, `ionice`, `chroot`, `strace`, `ltrace`, `unshare`, `nsenter`, `systemd-run`, `chrt`, `taskset`, `time`, `firejail`, `proxychains`, `proxychains4`, `torsocks`, `busybox` | `false` |

Notes on the table:

- `source` and `.` run FILE in the current shell, so FILE is a script as in `bash FILE`: `source /tmp/x.sh` is `wrapped`
  with `cmd: "/tmp/x.sh"`, and `source <(…)` / `source $F` is `wrapped-opaque` (`dynamic-command`).
- `script -c CMD` / `--command CMD` (util-linux) runs CMD through a shell, so it is `wrapped-script`; `script FILE` alone
  wraps nothing. `busybox APPLET args` is a command-introducer: `busybox rm -rf /` is `wrapped` with `cmd: "rm"` and
  `busybox sh -c "…"` reaches the script; `busybox --list` / `--install` stay `plain`.
- Shell options that take a value are skipped, so `bash -o pipefail -c "…"`, `bash -O extglob -c`, `--rcfile F -c`,
  `--init-file F -c` and `bash +x -c` give the script. After a shell's `-c`, a lone `--` ends the options (`sh -c -- "…"`).
- `sudo -s` / `-i` / `--shell` / `--login` hand their words to a shell as a script: `sudo -s "rm -rf /x"` and
  `sudo -i rm -rf /x` are `wrapped-script`. Real sudo backslash-escapes the words, so a single quoted string runs as one
  command name; the script is reported as written, which over-approximates.
- `runuser -l root -c "…"` and `-m root -c "…"` name the user as a positional (as `su` does), `runuser -u root` as a flag;
  both give the script.
- `xargs -I{} sh -c '{}'` (also `-i`, `--replace`, `-J`, any replacement string): the replacement string is filled from
  stdin at run time, so an inner word holding it is `DYNAMIC` when it is the command name or an argument of an inner
  wrapper. `sh -c '{}'` is `wrapped-opaque` (`dynamic-script`). A plain inner command keeps `{}` in its `args`
  (`xargs -I{} rm {}`).
- `su` and `runuser` are in the shell-interpreter row because both accept `-c "script"`.
- `eval` is in the shell-interpreter row because its positional args are joined and re-executed as a script.
- `exec` does not carry a script payload — it replaces the current process with its first positional arg.
- `env`, `timeout`, `nice`, `nohup` are command-introducers (added v0.8.0), `command` since v0.8.1-beta.0: they prefix another
  command but do not interpret a script.

- Added v0.9.0-beta.0, each read from its man page (URLs in `tests/introducers-more.test.ts`):
  - `setsid`, `stdbuf`, `ionice`, `strace`, `ltrace`, `unshare`, `nsenter`, `systemd-run`, `time` (the binary: a bare
    `time` is a shell keyword, so it appears as a call only as `\time`, `/usr/bin/time` or behind another wrapper),
    `firejail`, `proxychains`, `proxychains4`, `torsocks`: skip their own flags, then the inner command. Flags that act
    on a running process and run nothing (`ionice -p`, `chrt -p`/`-m`, `taskset -p`) give `plain`.
  - `chroot NEWROOT [CMD]`, `taskset MASK CMD`, `chrt [PRIORITY] CMD` skip one leading positional (`chrt` only when it
    is a number). `chroot NEWROOT` alone runs the default shell and stays `plain`.
  - `flock FILE CMD`, `flock FILE -c SCRIPT` / `--command SCRIPT`, `watch`, and `sg GROUP [-c] CMD` carry a script and
    are `wrapped-script`, so `isShellInterpreter` is true for them. `watch` joins its words and runs `sh -c`; with `-x` /
    `--exec` it runs them as an argv and is `wrapped`. `sg` passes one string to `/bin/sh`.
  - `caffeinate` is macOS only and not added.
  - zsh text is parsed as bash, where zsh's precommand words are plain command names, so the table lists them:
    `noglob CMD`, `nocorrect CMD`, `- CMD` and `repeat N CMD` are `wrapped`. `repeat N { … }` is `wrapped-opaque`
    (`dynamic-script`): bash syntax cannot show the block. zsh syntax that bash rejects throws `ParseSyntaxError`.
    fish text is not covered: only `fish -c SCRIPT` as a call is known, and its script is not parsed as fish.
- `xargs [opts] cmd args` (added v0.9.0-beta.0) is a command-introducer: the inner command is the first word after
  xargs's own options (value-taking options are skipped; see the registry for the list). `xargs` with no command runs
  `echo` and stays `plain`. `{}` and other replacement strings stay in the inner `args`.
- `env -S STR` / `-iS STR` / `-STR` / `--split-string[=]STR` (added v0.9.0-beta.0) is a `wrapped-script`. `env` splits
  STR itself and runs no shell, then reads the words and the ones after STR as its own arguments again. So `script` is
  an `env` call of exactly those words, each quoted: `env -S 'echo ;' rm` gives `env 'echo' ';' 'rm'`, and
  `unwrapDeepParsed` goes on to `echo` with the arguments `;` and `rm`. `args` is empty. The split follows GNU env:
  quotes, `\_` and the other escapes, a `#` comment, and `${NAME}` as one `DYNAMIC` word. A STR that env rejects (a bare
  `$X`, an unknown escape, an open quote) is `wrapped-opaque` with reason `dynamic-script`, as a dynamic `env -S "$X"`
  is. `env` stays out of `isShellInterpreter`, so check the reason, not only the predicate. `scriptToParse(layer)`
  returns `layer.script`, the text `innerAst` was parsed from. env's own options before STR stay in that call, and
  `--help`, `--version` and `-0` / `--null` make `env` `plain`: it runs no command then. One approximation is left: an
  unquoted `${NAME}` that stands alone is one `DYNAMIC` word, though env drops the word when the variable is unset, so
  the words after it may sit one place earlier. An unknown option of env is skipped, though env would refuse it.

**`find -exec` is not a wrapper — use `findExecCalls`** (added v0.9.0-beta.0). One `find` holds any number of
`-exec`, `-execdir`, `-ok`, `-okdir` clauses, so a single `wrapped` result would hide all but one.
`findExecCalls(callOrUnwrapped)` returns one `{ primary, terminator, call }` per clause in source order; `call` is a
synthetic CallExpr of the words up to the `;` / `+` terminator (`+` only counts straight after `{}`; `terminator` is
`null` when missing). Feed `call` to `resolveFlags`, `unwrapCall` or `unwrapDeep` (`find . -exec sudo rm {} \;`). For
`sudo find …` unwrap first and pass the result (or the last `unwrapDeep` layer); a raw `sudo find` CallExpr yields `[]`.
A word spelled `-exec` that is really another primary's argument is reported as a clause (over-approximation), and
the words after it are still searched for the next clause. find writes the file name over `{}`: a plain command keeps
`{}` as a literal word (`rm {}`), but in the command name or in the words of a wrapper (`sh -c 'rm {}'`) the word is
`DYNAMIC`, so that clause is `wrapped-opaque`.

---

## 7. `GLOBAL_VALUE_FLAGS` coverage and the escape hatch

Value-taking flags — flags that consume the next positional token as their value — must be declared for positional
alignment to be correct. Without the table, `git -C /tmp status` would produce `args: ["/tmp", "status"]` instead of
`args: ["status"]` with `-C`'s value captured in `flagValues`.

A single-letter flag glued to its value resolves like the spaced form: `git -C/tmp`, `git -C$DIR` and `make -j4` give
the flag plus its value (`["/tmp"]` or `[DYNAMIC]`) and leave the subcommand at `args[0]`. A dynamic `--flag=$X` keeps
the flag name and a `DYNAMIC` value. A static `--flag=/x` keeps its original token in `flags`, as before.

### Built-in default tools (v0.8.0; helm to ansible-playbook added v0.9.0-beta.0)

| Tool | Value-taking flags (built-in) |
|---|---|
| `git` | `-C`, `-c`, `--git-dir`, `--work-tree`, `--namespace`, `--exec-path`, `--super-prefix`, `--config-env` |
| `docker` | `-H`, `--host`, `--config`, `--context`, `--log-level`, `--tlscacert`, `--tlscert`, `--tlskey` |
| `kubectl` | `-n`, `--namespace`, `-s`, `--server`, `--context`, `--cluster`, `--kubeconfig`, `--token`, `--user`, `--as`, `--as-group`, `--certificate-authority`, `--client-certificate`, `--client-key` |
| `make` | `-C`, `--directory`, `-f`, `--file`, `--makefile`, `-I`, `--include-dir`, `-j`, `--jobs`, `-l`, `--load-average`, `-o`, `--old-file`, `--assume-old`, `-W`, `--what-if` |
| `tar` | `-C`, `--directory`, `-f`, `--file` |
| `xargs` | `-I`, `-n`, `--max-args`, `-P`, `--max-procs`, `-d`, `--delimiter`, `-E`, `-L`, `--max-lines`, `-s`, `--max-chars`, `-a`, `--arg-file` |
| `aws` | `--profile`, `--region`, `--endpoint-url`, `--output`, `--ca-bundle`, `--cli-read-timeout`, `--cli-connect-timeout` |
| `gcloud` | `--project`, `--account`, `--configuration`, `--format`, `--billing-project`, `--impersonate-service-account` |
| `terraform` | `-chdir` |
| `npm` | `--prefix`, `--registry`, `--workspace`, `-w`, `--userconfig`, `--globalconfig` |
| `cargo` | `--config`, `--color` |
| `gh` | `-R`, `--repo`, `--hostname` |
| `helm` | `-n`, `--namespace`, `--kube-context`, `--kubeconfig`, `--kube-token`, `--kube-apiserver`, `--kube-as-user`, `--kube-as-group`, `--kube-ca-file`, `--kube-tls-server-name`, `--burst-limit`, `--qps`, `--color`, `--colour`, `--content-cache`, `--registry-config`, `--repository-cache`, `--repository-config` |
| `pnpm` | `-C`, `--dir`, `--filter`, `--filter-prod`, `--test-pattern` |
| `bun` | `--cwd`, `--config`, `-c`, `--env-file` |
| `pip` | `--python`, `--cache-dir`, `--proxy`, `--retries`, `--timeout` |
| `uv` | `--directory`, `--project`, `--cache-dir`, `--config-file`, `--color` |
| `yarn` | `--cwd`, `--cache-folder`, `--modules-folder` (classic; berry takes a path positional instead) |
| `az` | `--subscription`, `--output`, `-o`, `--query` |
| `glab` | `-R`, `--repo`, `--hostname` |
| `kustomize` | `--load-restrictor`, `--load_restrictor`, `--helm-command` |
| `ansible-playbook` | `-i`, `-e`, `--extra-vars`, `-u`, `-c`, `-T`, `-l`, `-t`, `-f`, `-M`, `--private-key`, `--ssh-common-args`, `--sftp-extra-args`, `--scp-extra-args`, `--ssh-extra-args`, `--connection-password-file`, `--become-method`, `--become-user`, `--become-password-file`, `--skip-tags`, `--vault-id`, `--vault-password-file`, `--start-at-task` |

### The escape hatch — `ResolveFlagsOptions.globalFlags`

For tools not in the built-in table (e.g. plain `ansible`; only `ansible-playbook` is in the table), inject per-call
value-flags via `opts.globalFlags`. No module state; takes effect only for that call.

```ts
import { parse, findCalls, resolveFlags } from "@questi0nm4rk/shell-ast";

const ast = await parse("ansible all -i hosts.ini -m ping");
const call = findCalls(ast)[0]!;
const r = resolveFlags(call, { globalFlags: { ansible: ["-i"] } });
// r.cmd          === "ansible"
// r.args         === ["all", "ping"]
// r.flagValues   === { "-i": ["hosts.ini"] }
```

The `opts` object threads through `unwrapCall` and `unwrapDeep` — passing it at the top-level call is sufficient
for wrapper chains.

```ts
// Also works for sudo ansible:
const u = unwrapCall(sudoAnsibleCall, { globalFlags: { ansible: ["-i"] } });
// u.kind         === "wrapped"
// u.wrapper      === "sudo"
// u.flagValues   === { "-i": ["hosts.ini"] }   ← inner ansible's value-flag
```

### The wrapper escape hatch — `UnwrapOptions.wrapperResolver`

Consumers can identify command-introducing prefixes without adding tool knowledge to shell-ast's built-in registry.
The resolver receives `{ cmd, args, raw }`; `args` contains every word after the command as a string or the `DYNAMIC`
sentinel. Return the zero-based `innerArgIndex` where the inner command starts, or `undefined` when the call does not
match.

```ts
import { type CustomWrapperResolver, unwrapDeep } from "@questi0nm4rk/shell-ast";

const wrapperResolver: CustomWrapperResolver = ({ cmd, args }) => {
  if (cmd === "mise" && args[0] === "x" && args[1] === "--") {
    return { innerArgIndex: 2 };
  }
  if (cmd === "op" && args[0] === "run" && args[1] === "--") {
    return { innerArgIndex: 2 };
  }
  return undefined;
};

const chain = unwrapDeep(call, { wrapperResolver });
```

Built-in wrappers take precedence. The resolver is immutable per-call configuration: it does not register global
state, and recursive unwrap passes the same resolver through each layer. shell-ast validates the returned index,
constructs the inner `CallExpr` from the original words, and preserves a dynamic inner command as `wrapped-opaque`.
An index equal to `args.length` means the prefix matched with nothing after it (`mise x --`) and returns `plain`, the
same as a built-in wrapper with no inner command. Any other out-of-range or non-integer index throws `RangeError`.

The resolver receives `cmd` as written, after quote removal. `\mise` and `"mise"` arrive as `mise` (bash would run
`mise`), but a path arrives unchanged: `/usr/bin/mise` stays `plain` for a resolver that matches only `cmd === "mise"`.
Normalise the name in the resolver when policy should treat them the same, or use `resolvedCmd` below.

### Getting the basename: `resolvedCmd`

`cmd` on every `UnwrappedCall` and `ResolvedCall` is the command word as written (`/bin/rm`, not `rm`); that is a
deliberate contract, so a consumer can tell a path from a bare name. `resolvedCmd(call | unwrapped)` returns the
basename of the same word: `/bin/rm`, `/usr/bin/git` and `\rm` give `rm` and `git`, and `undefined` when the command is
dynamic. On a `wrapped` call it answers for the INNER command (`env /bin/rm -rf x` gives `rm`); on `wrapped-script` and
`wrapped-opaque` it answers for the wrapper. Match policy on `resolvedCmd(u)`, not on `u.cmd`.

### Quote removal and `command`

Unquoted and double-quoted words follow bash quote removal: `r\m`, `\rm` and `"rm"` all resolve to `rm`. Inside single
quotes a backslash stays; inside double quotes it goes only before `$`, `` ` ``, `"`, `\` and newline. A word with an
expansion (`r\m$x`, `$(echo rm)`) stays `DYNAMIC`.

`command [-p] [--] cmd args` is a built-in wrapper (since 0.8.1-beta.0): the inner `cmd` runs, skipping functions and aliases.
`command -v cmd` and `command -V cmd` (and clusters such as `-pv`) only look a name up and execute nothing, so they are
`plain` with `cmd: "command"`.

---

## 8. Pairing for ground truth — 3-ring framing

shell-ast is the **static ring** in a multi-layer defense:

```
┌──────────────────────────────────────────────────────────────────┐
│  static ring   shell-ast — what COULD run, before execution      │
│                fail TOWARD escalation on DYNAMIC / wrapped-opaque │
│                (can't see inside → treat as suspicious)           │
├──────────────────────────────────────────────────────────────────┤
│  runtime ring  execsnoop / auditd / strace -f — what DID run     │
│                kernel ground truth, no parsing ambiguity          │
├──────────────────────────────────────────────────────────────────┤
│  policy ring   ai-guardrails / hook-kit — deny / ask / warn      │
│                composed from both rings above                     │
└──────────────────────────────────────────────────────────────────┘
```

The two bottom rings are **complementary, not competing**. Static analysis runs before execution (zero runtime
overhead, catches the command before it fires). Runtime tracing provides ground truth for audit, forensics, and
anomaly detection after the fact. Static analysis cannot replace runtime tracing; runtime tracing cannot block
commands before they execute.

The conservative default for the static ring: when shell-ast returns `DYNAMIC` or `wrapped-opaque`, treat it as
**suspicious unless proven otherwise**. A consumer that passes through dynamic args silently is not using the API
safely. The `reason` field on `wrapped-opaque` lets the consumer calibrate — `"missing-script"` (bare `bash -c`) is
a different signal than `"dynamic-command"` (`sudo $CMD`) — but all three warrant escalation in a security-critical
context.
