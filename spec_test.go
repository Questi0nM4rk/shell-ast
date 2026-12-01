package shellast_test

import (
	"testing"

	shellast "github.com/Questi0nM4rk/shell-ast"
)

// Every built-in spec is valid, and passing the whole set back changes no result.
func TestBuiltinSpecsPassedBack(t *testing.T) {
	builtin := shellast.BuiltinSpecs()
	if len(builtin) == 0 {
		t.Fatal("no built-in spec")
	}
	for _, row := range readCorpus(t) {
		if row.Since > corpusGroup || row.Error != nil || row.Specs != nil {
			continue
		}
		plain, err := shellast.Analyze(row.Text, shellast.Options{Shell: row.Shell, Vars: row.Vars})
		if err != nil {
			t.Fatalf("%s: %v", row.ID, err)
		}
		again, err := shellast.Analyze(row.Text, shellast.Options{Shell: row.Shell, Vars: row.Vars, Specs: builtin})
		if err != nil {
			t.Fatalf("%s: with the built-in specs passed back: %v", row.ID, err)
		}
		if mustJSON(t, plain) != mustJSON(t, again) {
			t.Errorf("%s: the result changed when the built-in specs were passed back", row.ID)
		}
	}
}
