package shellast_test

import (
	"encoding/json"
	"testing"

	shellast "github.com/Questi0nM4rk/shell-ast"
)

// The process environment must not reach the analysis: a variable the call was not given is not
// known, whatever the process holds.
func TestEnvironmentIsNotRead(t *testing.T) {
	const text = `rm "$HOME/x" $LEAK ~/y; echo ${LEAK:-fallback}`
	before, err := shellast.Analyze(text, shellast.Options{Shell: "bash"})
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", "/leak")
	t.Setenv("LEAK", "leak")
	t.Setenv("IFS", ":")
	after, err := shellast.Analyze(text, shellast.Options{Shell: "bash"})
	if err != nil {
		t.Fatal(err)
	}
	want, got := mustJSON(t, before), mustJSON(t, after)
	if want != got {
		t.Errorf("the result changed with the environment:\n before %s\n after  %s", want, got)
	}
	for _, e := range after {
		for _, v := range append(e.Operands, e.Argv[1:]...) {
			if v.Kind != shellast.DynamicValue {
				t.Errorf("%s: %q is %s, want dynamic", e.Program, v.Text, v.Kind)
			}
		}
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// FuzzInvariants checks what holds for every text that parses: the same call gives the same
// result, a reason exists exactly when the execution is not exact, an execution invents no word,
// and only an opaque execution may have no program.
func FuzzInvariants(f *testing.F) {
	for _, row := range readCorpus(f) {
		f.Add(row.Text)
	}
	f.Fuzz(func(t *testing.T, text string) {
		opts := shellast.Options{Shell: "bash", Vars: map[string]string{"HOME": "/home/u"}}
		execs, err := shellast.Analyze(text, opts)
		if err != nil {
			return
		}
		again, err := shellast.Analyze(text, opts)
		if err != nil || mustJSON(t, execs) != mustJSON(t, again) {
			t.Fatalf("two calls differ for %q", text)
		}
		for _, e := range execs {
			invariants(t, text, e)
		}
	})
}

func invariants(t *testing.T, text string, e shellast.Execution) {
	t.Helper()
	if (e.Certainty == shellast.Exact) != (len(e.Reasons) == 0) {
		t.Fatalf("%q: certainty %s with %d reasons", text, e.Certainty, len(e.Reasons))
	}
	if e.Program == "" && e.Certainty != shellast.Opaque {
		t.Fatalf("%q: no program and certainty %s", text, e.Certainty)
	}
	words := len(e.Operands) + len(e.Subcommand)
	for _, use := range e.Options {
		words += len(use.Values)
	}
	if len(e.Argv) == 0 || words > len(e.Argv)-1 {
		t.Fatalf("%q: %d operands and values from %d words", text, words, len(e.Argv))
	}
}
