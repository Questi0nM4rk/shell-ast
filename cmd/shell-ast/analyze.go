package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"sort"
	"strings"

	shellast "github.com/Questi0nM4rk/shell-ast"
	"github.com/Questi0nM4rk/shell-ast/cmd/shell-ast/internal/kit"
)

// maxInput is one byte more than the largest text the package reads, so a text that is too large
// reaches it and is refused by its own rule.
const maxInput = 1<<20 + 1

// failure is the error of a call as a program reads it: a code, and the place when there is one.
type failure struct {
	Code   shellast.ErrorCode `json:"code"`
	Line   int                `json:"line,omitempty"`
	Column int                `json:"column,omitempty"`
	Path   string             `json:"path,omitempty"`
}

var nextStep = map[shellast.ErrorCode]string{
	shellast.ParseSyntax:      "the text is not valid for the named shell; treat it as a command that cannot be read",
	shellast.ParseSize:        "send a text of at most 1 MiB",
	shellast.SpecInvalid:      "fix the field named by data.error.path in the spec file",
	shellast.ShellUnsupported: "name the shell with --shell bash or --shell posix",
}

func failed(err *shellast.Error) kit.Result {
	return kit.Result{Code: kit.Failed, Message: err.Message, Data: map[string]any{
		"error": failure{Code: err.Code, Line: err.Line, Column: err.Column, Path: err.Path},
		"next":  nextStep[err.Code],
	}}
}

func analyze(stdin io.Reader, call kit.Call) (kit.Result, error) {
	shell, ok := call.Flags["shell"]
	if !ok {
		return kit.Result{}, &kit.Error{Code: kit.Usage, Message: "--shell is required: bash or posix", Next: "run shell-ast analyze --help"}
	}
	specs, specErr := readSpecs(call.Flags["spec"])
	if specErr != nil {
		return failed(specErr), nil
	}
	text, err := io.ReadAll(io.LimitReader(stdin, maxInput))
	if err != nil {
		return kit.Result{}, &kit.Error{Code: kit.Failed, Message: "standard input could not be read: " + err.Error(), Next: "pipe the shell text into the command"}
	}
	execs, err := shellast.Analyze(string(text), shellast.Options{Shell: shell, Specs: specs})
	var analysisErr *shellast.Error
	if errors.As(err, &analysisErr) {
		return failed(analysisErr), nil
	}
	if err != nil {
		return kit.Result{}, err
	}
	return kit.Result{Code: kit.OK, Message: lines(execs), Data: map[string]any{"executions": execs}}, nil
}

// readSpecs reads the caller's specs from a JSON file that holds a list of them.
func readSpecs(file string) ([]shellast.Spec, *shellast.Error) {
	if file == "" {
		return nil, nil
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, &shellast.Error{Code: shellast.SpecInvalid, Path: file, Message: err.Error()}
	}
	var specs []shellast.Spec
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&specs); err != nil {
		return nil, &shellast.Error{Code: shellast.SpecInvalid, Path: file, Message: file + ": " + err.Error()}
	}
	return specs, nil
}

// lines writes one line per execution for a person: certainty, program, options, operands,
// wrappers.
func lines(execs []shellast.Execution) string {
	out := make([]string, 0, len(execs))
	for _, e := range execs {
		out = append(out, line(e))
	}
	return strings.Join(out, "\n")
}

func line(e shellast.Execution) string {
	parts := []string{string(e.Certainty), e.Program}
	if e.Program == "" {
		parts[1] = "?"
	}
	parts = append(parts, e.Subcommand...)
	names := make([]string, 0, len(e.Options))
	for name := range e.Options {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		parts = append(parts, option(name, e.Options[name]))
	}
	for _, v := range e.Operands {
		parts = append(parts, word(v))
	}
	for _, v := range e.Via {
		parts = append(parts, "via:"+v.Program)
	}
	for _, r := range e.Reasons {
		parts = append(parts, "["+string(r.Code)+" "+r.Text+"]")
	}
	return strings.Join(parts, " ")
}

func option(name string, use shellast.OptionUse) string {
	values := make([]string, 0, len(use.Values))
	for _, v := range use.Values {
		values = append(values, word(v))
	}
	if len(values) == 0 {
		return "{" + name + "}"
	}
	return "{" + name + "=" + strings.Join(values, ",") + "}"
}

func word(v shellast.Value) string {
	if v.Kind == shellast.DynamicValue {
		return "?" + v.Text
	}
	return v.Text
}
