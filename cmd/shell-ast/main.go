// Command shell-ast is one binary whose verbs qsm.json declares. It adds nothing to what the
// package reports: analyze reads a shell text on standard input and prints its analysis.
package main

import (
	"io"
	"os"

	"github.com/Questi0nM4rk/shell-ast/cmd/shell-ast/internal/kit"
)

func main() {
	os.Exit(kit.Run("shell-ast", verbs(os.Stdin), os.Args[1:], os.Stdout, os.Stderr))
}

// verbs are the verbs qsm.json declares, each with its flags and what it runs.
func verbs(stdin io.Reader) []kit.Verb {
	return []kit.Verb{
		{
			Name:    "analyze",
			Summary: "Read a shell text on standard input and report every program it would run (exit 1 = the text or a spec file could not be read)",
			Flags: []kit.Flag{
				{Name: "shell", Help: "the shell the text is written for: bash or posix", Takes: true},
				{Name: "spec", Help: "a JSON file with a list of command specs, added over the built-in ones", Takes: true},
			},
			Run: func(call kit.Call) (kit.Result, error) { return analyze(stdin, call) },
		},
		{
			Name:    "doctor",
			Summary: "Report which tools this one needs are present, with how to install each missing one (exit 4 = missing)",
			Run:     doctor,
		},
	}
}

// doctor names each tool shell-ast needs that is not on PATH. It needs none.
func doctor(kit.Call) (kit.Result, error) {
	return kit.Doctor("shell-ast", []kit.Tool{}), nil
}
