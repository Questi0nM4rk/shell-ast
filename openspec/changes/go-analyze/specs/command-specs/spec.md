# Spec Delta

## Purpose

A command spec describes the shape of one program's command line: its options, which of them take
a value, its subcommands, and where a nested command sits. It lets the analysis give one name to
every spelling of an option. It never says what a command means.

## ADDED Requirements

### Requirement: One spec format for every program

A spec SHALL name a program and its dialect, each option with a canonical name, its spellings and
whether it takes a value (none, required, optional), and its subcommands. The built-in specs and
the specs a caller passes SHALL have this same form. A spec SHALL hold no judgement of the command:
no risk, no role, no permission.

#### Scenario: A built-in spec can be passed back unchanged

- **WHEN** the caller passes the built-in spec of `rm` as its own spec
- **THEN** every result is the same as without it

### Requirement: A spec says where a nested command is

For a program that runs another command, its spec SHALL say where that command is, as exactly one
of: the remaining words, a script in a word, a script on standard input, a template with a
placeholder, or a string the program splits by its own rules.

#### Scenario: A wrapper is a spec

- **WHEN** the text is `sudo -u root rm x`
- **THEN** the execution for `rm` has the wrapper `sudo`, and `-u root` is read as the option
  `user` with the value `root`, not as a command

### Requirement: Every spelling of an option gives one name

For a program with a spec, the options of an execution SHALL be keyed by canonical name, whatever
the spelling: separate short options, a cluster of short options, a long option, a long option with
`=value`, a short option with its value attached, and a value in the next word. The order of values
of one option SHALL be kept. The count of uses SHALL be kept.

#### Scenario: Clustered, separate and long spellings

- **WHEN** the texts are `rm -rf x`, `rm -r -f x` and `rm --recursive --force x`
- **THEN** all three give the same options, `recursive` and `force`, and the same operand `x`

#### Scenario: A value attached and a value apart

- **WHEN** the texts are `sudo -uroot id`, `sudo -u root id` and `sudo --user=root id`
- **THEN** all three give the option `user` with the value `root`

### Requirement: A shortened long option resolves only where the program accepts it

For a spec of dialect `gnu`, a long option given as a prefix SHALL resolve to the one option it is
a prefix of, an exact name winning over a prefix. A prefix of more than one option SHALL not be
resolved: it is reported as written with reason `ambiguous-abbrev`. For every other dialect, and
for a program without a spec, a prefix is never resolved.

#### Scenario: A unique prefix

- **WHEN** the text is `rm --recur --forc x` and the spec of `rm` is `gnu`
- **THEN** the options are `recursive` and `force`

#### Scenario: An ambiguous prefix

- **WHEN** a `gnu` spec has the options `--recursive` and `--readonly` and the text gives `--re`
- **THEN** the option is reported as `--re` with reason `ambiguous-abbrev`, and the execution is
  not `exact`

### Requirement: The end of options is respected

A word `--` SHALL end the options: every later word is an operand, also one that starts with `-`.
For a dialect that stops at the first operand, a word after the first operand is an operand; for a
dialect that permutes, an option after an operand is still an option.

#### Scenario: An operand that looks like an option

- **WHEN** the text is `rm -- -rf`
- **THEN** `rm` has no option and one operand, `-rf`

### Requirement: A program without a spec is never guessed

For a program with no spec the certainty SHALL be `no-spec`. A word that starts with `-` is
reported as an option under its text as written, no cluster is split, no prefix is resolved, and
the next word is never claimed as its value.

#### Scenario: An unknown program

- **WHEN** the text is `foo --forc -ab x`
- **THEN** the execution is `no-spec`, with the options `--forc` and `-ab` as written and the
  operand `x`

### Requirement: An option the spec does not name

An option of a program that has a spec, which that spec does not name, SHALL be kept as written
with reason `unknown-option`. When the spec's program runs a nested command and the unknown option
stands before that command, the nested execution SHALL be `opaque`, because the option may take the
next word as its value. Elsewhere the execution is `dynamic`.

#### Scenario: An unknown option of a wrapper

- **WHEN** the text is `sudo -Z make install` and the spec of `sudo` does not name `-Z`
- **THEN** the nested execution is `opaque` with reason `unknown-option` at `-Z`

### Requirement: A caller's spec is added over the built-in set

The caller SHALL be able to pass specs with a call. A caller's spec for a program replaces the
built-in spec of that program whole. A spec with an unknown field, a field of the wrong type, two
options with one spelling, or a nested command described in two ways SHALL be refused before any
analysis, with the path of the field that is wrong.

#### Scenario: A custom wrapper

- **WHEN** the caller passes a spec that says `mywrap` runs its remaining words, and the text is
  `mywrap rm x`
- **THEN** an execution for `rm` is returned with the wrapper `mywrap`

#### Scenario: A spec that contradicts itself

- **WHEN** the caller passes a spec in which `-f` is the short spelling of two options
- **THEN** the call is refused with an error that names the second option's `short` field

### Requirement: Subcommands select the options that apply

A spec SHALL be able to name subcommands, each with options of its own, to any depth. The
execution reports the subcommand words in order. Options of the program placed before the
subcommand are resolved by the program's options, also the ones that take a value.

#### Scenario: A global option with a value before the subcommand

- **WHEN** the text is `git -C /tmp push --force`
- **THEN** the execution is `git` with subcommand `push`, the option `directory` with value `/tmp`,
  and the option `force`
