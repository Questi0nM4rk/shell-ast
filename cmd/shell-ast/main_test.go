package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	shellast "github.com/Questi0nM4rk/shell-ast"
	"github.com/Questi0nM4rk/shell-ast/cmd/shell-ast/internal/kit"
)

type envelope struct {
	Code string `json:"code"`
	Exit int    `json:"exit"`
	Data struct {
		Executions json.RawMessage `json:"executions"`
		Error      json.RawMessage `json:"error"`
		Tools      []any           `json:"tools"`
	} `json:"data"`
}

// run calls the binary's verbs as a shell does, with text on standard input, and reads its one
// envelope.
func run(t *testing.T, stdin string, argv ...string) envelope {
	t.Helper()
	var stdout, stderr bytes.Buffer
	exit := kit.Run("shell-ast", verbs(strings.NewReader(stdin)), append(argv, "--json"), &stdout, &stderr)
	var got envelope
	if err := json.Unmarshal(stdout.Bytes(), &got); err != nil {
		t.Fatalf("not one envelope: %q: %v", stdout.String(), err)
	}
	if got.Exit != exit {
		t.Fatalf("the envelope says exit %d and Run returned %d", got.Exit, exit)
	}
	return got
}

func TestAnalyzeFromAPipe(t *testing.T) {
	got := run(t, "rm -rf build\n", "analyze", "--shell", "bash")
	if got.Code != "ok" || got.Exit != 0 {
		t.Fatalf("analyze: %+v", got)
	}
	var execs []shellast.Execution
	if err := json.Unmarshal(got.Data.Executions, &execs); err != nil {
		t.Fatal(err)
	}
	if len(execs) != 1 || execs[0].Program != "rm" || len(execs[0].Options) != 2 {
		t.Fatalf("want one rm with two options, got %s", got.Data.Executions)
	}
	for _, name := range []string{"recursive", "force"} {
		if _, ok := execs[0].Options[name]; !ok {
			t.Errorf("option %s is missing: %s", name, got.Data.Executions)
		}
	}
}

func TestShellIsRequired(t *testing.T) {
	if got := run(t, "ls", "analyze"); got.Code != "usage" || got.Exit != 2 {
		t.Fatalf("analyze without --shell: %+v", got)
	}
}

func TestSyntaxErrorIsFailedWithItsPlace(t *testing.T) {
	got := run(t, "cat <", "analyze", "--shell", "bash")
	if got.Code != "failed" || got.Exit != 1 {
		t.Fatalf("a text that does not parse: %+v", got)
	}
	if want := `{"code":"parse-syntax","line":1,"column":5}`; string(got.Data.Error) != want {
		t.Errorf("data.error: want %s, got %s", want, got.Data.Error)
	}
}

func TestSpecFileWithAWrongFieldIsFailed(t *testing.T) {
	file := filepath.Join(t.TempDir(), "specs.json")
	if err := os.WriteFile(file, []byte(`[{"program":"tool","dialect":"gnu","nope":1}]`), 0o600); err != nil {
		t.Fatal(err)
	}
	got := run(t, "tool x", "analyze", "--shell", "bash", "--spec", file)
	if got.Code != "failed" || !strings.Contains(string(got.Data.Error), `"code":"spec-invalid"`) {
		t.Fatalf("a spec file with an unknown field: %+v %s", got, got.Data.Error)
	}
}

func TestDoctorNeedsNothing(t *testing.T) {
	got := run(t, "", "doctor")
	if got.Code != "ok" || got.Data.Tools == nil || len(got.Data.Tools) != 0 {
		t.Fatalf("doctor: %+v", got)
	}
}

func TestUndeclaredVerbIsUsage(t *testing.T) {
	if got := run(t, "", "nope"); got.Code != "usage" || got.Exit != 2 {
		t.Fatalf("nope: %+v", got)
	}
}

type corpusRow struct {
	ID    string            `json:"id"`
	Shell string            `json:"shell"`
	Vars  map[string]string `json:"vars"`
	Specs []shellast.Spec   `json:"specs"`
	Text  string            `json:"text"`
}

// The built binary and the package must not drift: every corpus row goes through the binary and
// its executions are compared, byte for byte, with what the package returns. A row that gives
// variables is left out, because the binary has no way to pass them.
func TestBinaryAgreesWithThePackage(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "shell-ast")
	build := exec.CommandContext(context.Background(), "go", "build", "-o", bin, ".")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	data, err := os.ReadFile("../../testdata/corpus.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	compared, skipped := 0, 0
	for _, text := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(text) == "" {
			continue
		}
		var row corpusRow
		if err := json.Unmarshal([]byte(text), &row); err != nil {
			t.Fatal(err)
		}
		if len(row.Vars) > 0 {
			skipped++
			continue
		}
		compared++
		if problem := compare(t, bin, row); problem != "" {
			t.Errorf("%s: %s", row.ID, problem)
		}
	}
	t.Logf("%d rows through the binary, %d left out for their variables", compared, skipped)
}

// through runs the built binary on one row and reads its envelope.
func through(t *testing.T, bin string, row corpusRow) (envelope, string) {
	t.Helper()
	args := []string{"analyze", "--shell", row.Shell, "--json"}
	if row.Specs != nil {
		file := filepath.Join(t.TempDir(), "specs.json")
		specs, err := json.Marshal(row.Specs)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, specs, 0o600); err != nil {
			t.Fatal(err)
		}
		args = append(args, "--spec", file)
	}
	cmd := exec.CommandContext(context.Background(), bin, args...)
	cmd.Stdin = strings.NewReader(row.Text)
	cmd.Env = append(os.Environ(), fmt.Sprintf("QSM_OWNER=shell-ast:%d", os.Getpid()))
	out, err := cmd.Output()
	var exit *exec.ExitError
	if err != nil && !errors.As(err, &exit) {
		t.Fatal(err)
	}
	var got envelope
	if err := json.Unmarshal(out, &got); err != nil {
		return got, fmt.Sprintf("not one envelope: %q", out)
	}
	return got, ""
}

func compare(t *testing.T, bin string, row corpusRow) string {
	t.Helper()
	got, problem := through(t, bin, row)
	if problem != "" {
		return problem
	}
	execs, err := shellast.Analyze(row.Text, shellast.Options{Shell: row.Shell, Specs: row.Specs})
	if err != nil {
		if got.Code == "ok" {
			return "the package returns an error and the binary says ok"
		}
		return ""
	}
	want, err := json.Marshal(execs)
	if err != nil {
		t.Fatal(err)
	}
	if string(got.Data.Executions) != string(want) {
		return fmt.Sprintf("the binary gives %s, the package %s", got.Data.Executions, want)
	}
	return ""
}
