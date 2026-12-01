package shellast_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"testing"

	shellast "github.com/Questi0nM4rk/shell-ast"
)

// corpusGroup is the task group of openspec/changes/go-analyze/tasks.md the code has reached.
// A row of testdata/corpus.jsonl is active when its "since" is not above it.
const corpusGroup = 4

type wantExec struct {
	Program     *string             `json:"program"`
	Sub         []string            `json:"sub"`
	Options     map[string][]string `json:"options"`
	Operands    []string            `json:"operands"`
	Argv        []string            `json:"argv"`
	Via         []string            `json:"via"`
	Reads       []string            `json:"reads"`
	Writes      []string            `json:"writes"`
	Appends     []string            `json:"appends"`
	Certainty   *string             `json:"certainty"`
	Reasons     *[]string           `json:"reasons"`
	ReasonSpans [][2]int            `json:"reasonSpans"`
}

type wantError struct {
	Code   string `json:"code"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
	Path   string `json:"path"`
}

type corpusRow struct {
	ID    string            `json:"id"`
	Since int               `json:"since"`
	Src   string            `json:"src"`
	Shell string            `json:"shell"`
	Vars  map[string]string `json:"vars"`
	Specs []shellast.Spec   `json:"specs"`
	Text  string            `json:"text"`
	Want  []wantExec        `json:"want"`
	Error *wantError        `json:"error"`
}

func readCorpus(t testing.TB) []corpusRow {
	t.Helper()
	data, err := os.ReadFile("testdata/corpus.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	var rows []corpusRow
	seen := map[string]bool{}
	for i, text := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(text) == "" {
			continue
		}
		var row corpusRow
		dec := json.NewDecoder(strings.NewReader(text))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&row); err != nil {
			t.Fatalf("corpus line %d: %v", i+1, err)
		}
		if row.ID == "" || row.Since == 0 || row.Src == "" || seen[row.ID] {
			t.Fatalf("corpus line %d: id, since and src are required and id is unique", i+1)
		}
		seen[row.ID] = true
		rows = append(rows, row)
	}
	return rows
}

// show renders a value the way a corpus row writes it: a dynamic value has a leading "?".
func show(v shellast.Value) string {
	if v.Kind == shellast.DynamicValue {
		return "?" + v.Text
	}
	return v.Text
}

func showAll(vs []shellast.Value) []string {
	out := make([]string, 0, len(vs))
	for _, v := range vs {
		out = append(out, show(v))
	}
	return out
}

func showVia(v shellast.Via) string {
	var parts []string
	if v.RunAs != nil {
		parts = append(parts, "runAs="+show(*v.RunAs))
	}
	if v.Dir != nil {
		parts = append(parts, "dir="+show(*v.Dir))
	}
	names := make([]string, 0, len(v.Env))
	for name := range v.Env {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		parts = append(parts, "env:"+name+"="+show(v.Env[name]))
	}
	for _, name := range v.Unset {
		parts = append(parts, "unset:"+name)
	}
	if len(parts) == 0 {
		return v.Program
	}
	return v.Program + "(" + strings.Join(parts, ",") + ")"
}

func showReason(r shellast.Reason) string {
	at := string(r.At)
	if r.Index != nil {
		at += fmt.Sprintf(":%d", *r.Index)
	}
	return string(r.Code) + " " + at + " " + r.Text
}

// project writes an execution the way a corpus row writes one, every field filled.
func project(got shellast.Execution) wantExec {
	opts := map[string][]string{}
	for name, use := range got.Options {
		opts[name] = showAll(use.Values)
	}
	via := make([]string, 0, len(got.Via))
	for _, v := range got.Via {
		via = append(via, showVia(v))
	}
	reasons := make([]string, 0, len(got.Reasons))
	spans := make([][2]int, 0, len(got.Reasons))
	for _, r := range got.Reasons {
		reasons = append(reasons, showReason(r))
		spans = append(spans, [2]int{r.Span.Start, r.Span.End})
	}
	certainty := string(got.Certainty)
	sub := got.Subcommand
	if sub == nil {
		sub = []string{}
	}
	return wantExec{
		Program: &got.Program, Sub: sub, Options: opts,
		Operands: showAll(got.Operands), Argv: showAll(got.Argv), Via: via,
		Reads: showAll(got.IO.Reads), Writes: showAll(got.IO.Writes), Appends: showAll(got.IO.Appends),
		Certainty: &certainty, Reasons: &reasons, ReasonSpans: spans,
	}
}

func fields(t *testing.T, w wantExec) map[string]json.RawMessage {
	t.Helper()
	data, err := json.Marshal(w)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]json.RawMessage{}
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// diff returns what of want the execution does not match. A field want leaves out is not compared.
func diff(t *testing.T, want wantExec, got shellast.Execution) []string {
	t.Helper()
	gotFields := fields(t, project(got))
	var out []string
	for name, w := range fields(t, want) {
		if string(w) == "null" {
			continue
		}
		if string(w) != string(gotFields[name]) {
			out = append(out, fmt.Sprintf("%s: want %s, got %s", name, w, gotFields[name]))
		}
	}
	sort.Strings(out)
	return out
}

func checkRow(t *testing.T, row corpusRow, got []shellast.Execution, err error) []string {
	t.Helper()
	if row.Error != nil {
		var e *shellast.Error
		if !errors.As(err, &e) {
			return []string{fmt.Sprintf("want error %s, got %v", row.Error.Code, err)}
		}
		gotErr := wantError{Code: string(e.Code), Line: e.Line, Column: e.Column, Path: e.Path}
		if gotErr != *row.Error {
			return []string{fmt.Sprintf("want error %+v, got %+v", *row.Error, gotErr)}
		}
		if len(got) != 0 {
			return []string{"an error came with executions"}
		}
		return nil
	}
	if err != nil {
		return []string{"unexpected error: " + err.Error()}
	}
	if len(got) != len(row.Want) {
		programs := make([]string, 0, len(got))
		for _, e := range got {
			programs = append(programs, e.Program)
		}
		return []string{fmt.Sprintf("want %d executions, got %d: %v", len(row.Want), len(got), programs)}
	}
	var out []string
	for i, want := range row.Want {
		for _, d := range diff(t, want, got[i]) {
			out = append(out, fmt.Sprintf("execution %d: %s", i, d))
		}
	}
	return out
}

func TestCorpus(t *testing.T) {
	rows := readCorpus(t)
	active := 0
	for _, row := range rows {
		if row.Since > corpusGroup {
			continue
		}
		active++
		t.Run(row.ID, func(t *testing.T) {
			got, err := shellast.Analyze(row.Text, shellast.Options{Shell: row.Shell, Vars: row.Vars, Specs: row.Specs})
			for _, problem := range checkRow(t, row, got, err) {
				t.Errorf("%q: %s", row.Text, problem)
			}
		})
	}
	t.Logf("corpus: %d rows, %d active at group %d", len(rows), active, corpusGroup)
}

// The JSON of an execution is the contract of the binary. This line is that contract.
const goldenExecution = `{"program":"rm","subcommand":[],"options":{"force":{"count":1,"values":[]},"recursive":{"count":1,"values":[]}},"operands":[{"kind":"dynamic","text":"$DIR"}],"argv":[{"kind":"literal","text":"rm"},{"kind":"literal","text":"-rf"},{"kind":"dynamic","text":"$DIR"}],"via":[{"program":"sudo","runAs":{"kind":"literal","text":"root"}}],"io":{"reads":[],"writes":[],"appends":[]},"env":{},"context":{"pipeline":true},"certainty":"dynamic","reasons":[{"code":"dynamic-word","span":{"start":16,"end":20},"text":"$DIR","at":"operand","index":0}],"span":{"start":0,"end":20}}`

func TestExecutionJSON(t *testing.T) {
	zero := 0
	lit := func(s string) shellast.Value { return shellast.Value{Kind: shellast.Literal, Text: s} }
	dir := shellast.Value{Kind: shellast.DynamicValue, Text: "$DIR"}
	root := lit("root")
	exec := shellast.Execution{
		Program:    "rm",
		Subcommand: []string{},
		Options: map[string]shellast.OptionUse{
			"recursive": {Count: 1, Values: []shellast.Value{}},
			"force":     {Count: 1, Values: []shellast.Value{}},
		},
		Operands:  []shellast.Value{dir},
		Argv:      []shellast.Value{lit("rm"), lit("-rf"), dir},
		Via:       []shellast.Via{{Program: "sudo", RunAs: &root}},
		IO:        shellast.IO{Reads: []shellast.Value{}, Writes: []shellast.Value{}, Appends: []shellast.Value{}},
		Env:       map[string]shellast.Value{},
		Context:   shellast.Context{Pipeline: true},
		Certainty: shellast.Dynamic,
		Reasons: []shellast.Reason{{
			Code: shellast.DynamicWord, Span: shellast.Span{Start: 16, End: 20}, Text: "$DIR",
			At: shellast.AtOperand, Index: &zero,
		}},
		Span: shellast.Span{Start: 0, End: 20},
	}
	got, err := json.Marshal(exec)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != goldenExecution {
		t.Errorf("the JSON of an execution changed:\n got %s\nwant %s", got, goldenExecution)
	}
}
