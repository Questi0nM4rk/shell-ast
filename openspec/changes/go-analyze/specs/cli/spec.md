# Spec Delta

## Purpose

The `shell-ast` binary gives the analysis to a caller that is not a Go program: a hook, a shell
script, a person at a terminal. It adds nothing to what the package reports.

## ADDED Requirements

### Requirement: The verb analyze reads a shell text and prints its analysis

`shell-ast analyze --shell <name>` SHALL read the whole of standard input as the shell text and,
with `--json`, print exactly one line on standard output: the envelope of the qsm-stack contract,
whose `data` holds the executions exactly as the package returns them. Without `--json` it SHALL
print one line per execution that a person can read. The verb SHALL start no process and write no
file.

#### Scenario: A command analysed from a pipe

- **WHEN** `echo 'rm -rf build' | shell-ast analyze --shell bash --json` is run
- **THEN** the exit is 0 and the one line printed is an envelope with code `ok` whose `data` holds
  one execution, `rm`, with the options `recursive` and `force`

#### Scenario: The shell is not named

- **WHEN** `shell-ast analyze --json` is run without `--shell`
- **THEN** the outcome is `usage`, exit 2, and the message names `--shell`

### Requirement: A caller's specs come from one file

`--spec <file>` SHALL name one JSON file that holds a list of command specs, added to the built-in
ones. A file that cannot be read, that is not such a list, or that holds a field the spec format
does not have SHALL be refused before the text is analysed.

#### Scenario: A spec file with a field that does not exist

- **WHEN** the file holds `[{"program":"tool","dialect":"gnu","nope":1}]`
- **THEN** the outcome is `failed` and `data.error.code` is `spec-invalid`

### Requirement: An unreadable text is told apart from a broken tool

When the shell text cannot be parsed, the outcome SHALL be `failed` and `data.error` SHALL hold the
code `parse-syntax` with the line and the column. A text over the size limit gives the code
`parse-size`. A spec file that is wrong gives the code `spec-invalid` with the path of the field.
A caller SHALL be able to decide from `data.error.code` alone, never from the message.

#### Scenario: A syntax error from a pipe

- **WHEN** `echo 'cat <' | shell-ast analyze --shell bash --json` is run
- **THEN** the exit is 1 and the envelope has code `failed` and
  `data.error` equal to `{"code":"parse-syntax","line":1,"column":5}`

### Requirement: The binary keeps the tool contracts

The binary SHALL declare its verbs in `qsm.json`, refuse every other verb as `usage`, and carry the
verb `doctor`, which reports that the tool needs nothing and ends `ok`.

#### Scenario: Doctor of a tool that needs nothing

- **WHEN** `shell-ast doctor --json` is run
- **THEN** the exit is 0 and `data.tools` is an empty list
