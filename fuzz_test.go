package shellast_test

import (
	"testing"

	shellast "github.com/Questi0nM4rk/shell-ast"
)

// FuzzAnalyze checks that no text makes the analysis panic, and that every span it returns lies
// inside the text.
func FuzzAnalyze(f *testing.F) {
	for _, row := range readCorpus(f) {
		f.Add(row.Text)
	}
	f.Fuzz(func(t *testing.T, text string) {
		for _, shell := range shellast.Shells() {
			execs, err := shellast.Analyze(text, shellast.Options{Shell: shell})
			if err != nil {
				continue
			}
			for _, e := range execs {
				inside(t, text, e.Span)
				for _, r := range e.Reasons {
					inside(t, text, r.Span)
				}
			}
		}
	})
}

func inside(t *testing.T, text string, s shellast.Span) {
	t.Helper()
	if s.Start < 0 || s.End < s.Start || s.End > len(text) {
		t.Fatalf("span %+v is outside a text of %d bytes: %q", s, len(text), text)
	}
}

func BenchmarkAnalyzeCorpus(b *testing.B) {
	rows := readCorpus(b)
	b.ResetTimer()
	for b.Loop() {
		for _, row := range rows {
			if _, err := shellast.Analyze(row.Text, shellast.Options{Shell: "bash", Vars: row.Vars}); err != nil {
				continue // a row may hold a text that does not parse; the benchmark measures both
			}
		}
	}
}
