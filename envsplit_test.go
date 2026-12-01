package shellast

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
)

// testdata/words/env-split.jsonl is recorded from GNU env 9.12: the words it hands to a command
// for each -S string, or null when it refuses the string.
func TestSplitEnvAgainstRecordedEnv(t *testing.T) {
	data, err := os.ReadFile("testdata/words/env-split.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	lines := 0
	for _, line := range strings.Split(string(data), "\n") {
		if line == "" {
			continue
		}
		lines++
		var row struct {
			Str   string   `json:"str"`
			Words []string `json:"words"`
		}
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatal(err)
		}
		if problem := checkSplit(row.Str, row.Words); problem != "" {
			t.Error(problem)
		}
	}
	if lines != 37 {
		t.Errorf("the fixture has %d lines, want 37", lines)
	}
}

func checkSplit(str string, want []string) string {
	got, ok := splitEnv(str)
	if want == nil {
		if ok {
			return fmt.Sprintf("%q: env refuses it, got %v", str, got)
		}
		return ""
	}
	texts := []string{}
	for _, v := range got {
		texts = append(texts, v.Text)
	}
	if !ok || !reflect.DeepEqual(texts, want) {
		return fmt.Sprintf("%q: env gives %q, got %q (ok %v)", str, want, texts, ok)
	}
	return ""
}
