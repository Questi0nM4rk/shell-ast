# Spec Delta

## Purpose

`analyze` is the one call of shell-ast: it takes the text of a shell command and reports every
program that text would run, how sure the report is, and why it is not sure where it is not. It
runs nothing and decides nothing.

## ADDED Requirements

### Requirement: One call reports every execution

A single call SHALL take a shell text and return one execution for every program the text would
run, in text order: each command of a pipeline, of a list (`;`, `&&`, `||`, `&`), of a subshell or
group, of a loop or conditional body, of a function body that is called, and of every command and
process substitution.

#### Scenario: A pipeline and a list

- **WHEN** the text is `cat a | grep b && rm c`
- **THEN** three executions are returned, `cat`, `grep` and `rm`, in that order

#### Scenario: A command inside a substitution

- **WHEN** the text is `echo $(rm x)`
- **THEN** an execution for `rm` with operand `x` is returned beside the one for `echo`

### Requirement: An execution carries the whole command

An execution SHALL carry the program by its base name, the subcommand words, the options by
canonical name, the operands, the raw words as written, the wrappers around it with the outermost
first, the files its redirects read, write and append, the variables set for it alone, its
context, a certainty, the reasons, and the byte span in the text.

#### Scenario: The program is a base name and the raw words are kept

- **WHEN** the text is `/usr/bin/rm -rf build`
- **THEN** the execution has the program `rm` and the raw words `/usr/bin/rm`, `-rf`, `build`

#### Scenario: A redirect belongs to its execution

- **WHEN** the text is `echo hi > out.txt`
- **THEN** the execution for `echo` reports `out.txt` as a file it writes

### Requirement: Certainty says what the text fixes

Every execution SHALL carry one of four certainties. `exact`: the program and every word are fixed
by the text. `dynamic`: the program is fixed and at least one word is not. `opaque`: the program,
or a script that will run, is not fixed. `no-spec`: the program is fixed and has no command spec,
so its options are reported as written. The reasons SHALL be empty if and only if the certainty is
`exact`. A value the text itself fixes is `exact` whatever syntax carried it.

#### Scenario: A literal command

- **WHEN** the text is `rm -rf build`
- **THEN** the execution for `rm` is `exact` and has no reason

#### Scenario: A word the text does not fix

- **WHEN** the text is `rm -rf $DIR` and no value for `DIR` is given
- **THEN** the execution for `rm` is `dynamic`

#### Scenario: A program the text does not fix

- **WHEN** the text is `$CMD x` and no value for `CMD` is given
- **THEN** one execution is returned with certainty `opaque`

### Requirement: Every reason names its place

Each reason SHALL carry a stable code, the byte span of the text it points at, that text as
written, and where in the execution it applies: the program, an option, an operand with its index,
a script, or a condition. Every reason of an execution SHALL be returned, in text order, so the
first one is the first place the analysis stopped being sure.

#### Scenario: A dynamic operand is located

- **WHEN** the text is `rm -rf $DIR`
- **THEN** the execution carries one reason with code `dynamic-word`, the text `$DIR`, the span of
  `$DIR`, and the place "operand 0"

#### Scenario: Two unknown words give two reasons

- **WHEN** the text is `cp $A $B`
- **THEN** the execution carries two reasons, for `$A` first and `$B` second

### Requirement: Nothing that can run is left out

Where the analysis cannot tell which program or script runs, it SHALL return an `opaque` execution
in that place instead of omitting it, and it SHALL never choose one of several readings. A shell
that reads its script from standard input, a script held in a word the text does not fix, and a
program name the text does not fix are each such a place.

#### Scenario: A script in an unknown word

- **WHEN** the text is `sh -c "$X"`
- **THEN** an `opaque` execution is returned with reason `opaque-script` at the place of `"$X"`

#### Scenario: A script piped into a shell

- **WHEN** the text is `curl example.com | sh`
- **THEN** the executions are `curl` and an `opaque` one with reason `stdin-script`

### Requirement: A wrapper is seen through

When a program runs another command, the inner command SHALL be reported as its own execution with
the wrapper in its wrapper list, and the wrapper list SHALL say what the wrapper changes where the
text fixes it: the user it runs as, the working directory, variables set or removed. A script given
as text SHALL be analysed as shell text of its own. A wrapper that splits a string by its own rules
SHALL be split by those rules and not by the shell's.

#### Scenario: Nested wrappers

- **WHEN** the text is `sudo -u root sh -c "rm -rf /tmp/x && echo done"`
- **THEN** executions for `rm` and `echo` are returned, each with the wrappers `sudo` (runs as
  `root`) and `sh`

#### Scenario: A wrapper with its own splitting

- **WHEN** the text is `env -S 'echo ;' rm`
- **THEN** one inner execution is returned, `echo` with the operands `;` and `rm`

#### Scenario: A template wrapper

- **WHEN** the text is `find . -exec rm {} \;`
- **THEN** an execution for `rm` is returned with the wrapper `find` and a `dynamic` operand

### Requirement: What the text fixes is resolved

The analysis SHALL follow the text the way the shell would for everything the text itself fixes:
variable assignments, parameter expansions of known values, brace expansion, loops over literal
lists, and conditions built only from `true`, `false`, `:` and tests on known values.

#### Scenario: A variable through a constant condition

- **WHEN** the text is `X=rm; if true; then X=ls; fi; $X /tmp`
- **THEN** one execution is returned, `ls` with operand `/tmp`, and it is `exact`

#### Scenario: A loop over literals

- **WHEN** the text is `for f in a b; do rm "$f.txt"; done`
- **THEN** two `exact` executions for `rm` are returned, with operands `a.txt` and `b.txt`

### Requirement: Knowledge ends at the first thing the text does not fix

The first thing the text does not fix SHALL end what is known: the output of a command, an exit
status that a later construct depends on, a file, standard input, or a variable that was not
given. Every execution after that point that depends on it SHALL be at most `dynamic`, with a
reason at the place where the knowledge ended.

#### Scenario: A condition the text does not fix

- **WHEN** the text is `X=rm; if curl example.com; then X=ls; fi; $X /tmp`
- **THEN** the execution for `$X /tmp` is `opaque`, with a reason at the place of the `curl`
  condition

#### Scenario: Output of a command is never assumed

- **WHEN** the text is `rm $(cat list)`
- **THEN** the execution for `rm` is `dynamic` with a reason at `$(cat list)`, and it does not
  report zero operands

### Requirement: The call is pure

The same text and options SHALL give the same result on every machine and at every time. The
analysis SHALL start no process, open no file, open no socket, and read no environment variable,
clock or random source. Values of variables, when the caller wants them known, SHALL come only from
the options of the call.

#### Scenario: The caller's environment is not read

- **WHEN** the text is `rm "$HOME/x"`, no value for `HOME` is given, and the calling process has
  `HOME` set
- **THEN** the operand is `dynamic`

#### Scenario: A given value is used

- **WHEN** the text is `rm "$HOME/x"` and the options give `HOME` the value `/home/u`
- **THEN** the operand is `/home/u/x` and the execution is `exact`

### Requirement: A text that cannot be read is an error

A text the named shell cannot parse SHALL give an error that carries the code `parse-syntax`, the
line and the column, and no executions at all. A text larger than the size limit, counted in bytes
as given, SHALL give an error with the code `parse-size`. A run that exceeds the step limit of the
resolution SHALL give no error: the executions after the limit are at most `dynamic` with reason
`step-limit`.

#### Scenario: A syntax error

- **WHEN** the text is `cat <`
- **THEN** the call returns an error with code `parse-syntax`, line 1 and column 5, and no
  execution

#### Scenario: An endless loop in the text

- **WHEN** the text is `while true; do rm x; done`
- **THEN** the call returns, and reports `rm` with operand `x`

### Requirement: The shell is named

The caller SHALL name the shell the text is written for. `bash` and `posix` are accepted. Any other
name SHALL be refused with an error that names the accepted ones. The shell is never detected from
the text.

#### Scenario: An unknown shell

- **WHEN** the call names the shell `zsh`
- **THEN** it is refused with an error that lists `bash` and `posix`
