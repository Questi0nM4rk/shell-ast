package shellast

import "fmt"

// RunsKind says how a program that runs another command holds that command.
type RunsKind string

// The kinds.
const (
	// RunsRest: the words after the program's own options are the command.
	RunsRest RunsKind = "rest"
	// RunsScript: a word holds a script that a shell runs.
	RunsScript RunsKind = "script"
	// RunsClauses: commands stand between a start word and a terminator, as in find -exec.
	RunsClauses RunsKind = "clauses"
	// RunsOpaque: the program runs something this package cannot read yet.
	RunsOpaque RunsKind = "opaque"
)

// Runs says where the command of a wrapper is and what the wrapper changes for it. The fields
// that name an option hold the ID of an option of the same spec.
type Runs struct {
	Kind RunsKind `json:"kind"`
	// Skip is the number of operands before the command: the duration of timeout.
	Skip int `json:"skip,omitempty"`
	// Assignments: NAME=VALUE words before the command set variables for it, as with env.
	Assignments bool `json:"assignments,omitempty"`
	// Flag is the option that marks a script. When the option takes a value, the value is the
	// script; otherwise the first operand is.
	Flag string `json:"flag,omitempty"`
	// Join: the operands, joined by spaces, are the script, as with eval.
	Join bool `json:"join,omitempty"`
	// Stdin: without a script the program reads one from standard input.
	Stdin bool `json:"stdin,omitempty"`
	// Fresh: the script runs in a new shell, which does not see the variables of the text.
	Fresh bool `json:"fresh,omitempty"`
	// Shell lists the options that make the program run its command through a shell.
	Shell []string `json:"shell,omitempty"`
	// Nothing lists the options with which the program runs no command at all.
	Nothing []string `json:"nothing,omitempty"`
	// Split is the option whose value the program splits into words by the rules of env -S.
	Split string `json:"split,omitempty"`
	// Appends: the program adds operands it reads from standard input, as xargs does.
	Appends bool `json:"appends,omitempty"`
	// Default is the command the program runs when it is given none, as xargs runs echo.
	Default string `json:"default,omitempty"`
	// Inline: the command runs in the shell of the text, so a shell builtin is one. Without it
	// the command is a program: neither a function nor a builtin of the text's shell.
	Inline bool `json:"inline,omitempty"`
	// Placeholder lists the options whose value is replaced inside the command by input.
	Placeholder []string `json:"placeholder,omitempty"`
	// Starts lists the words that begin a clause, for RunsClauses.
	Starts []string `json:"starts,omitempty"`
	// RunAs, Dir and Unset are the options that name the user, the directory and the variables
	// removed for the command.
	RunAs string `json:"runAs,omitempty"`
	Dir   string `json:"dir,omitempty"`
	Unset string `json:"unset,omitempty"`
}

func (r *Runs) validate(at string, s Spec) *Error {
	switch r.Kind {
	case RunsRest, RunsScript, RunsClauses, RunsOpaque:
	default:
		return invalid(at+".kind", "the kind is %q, %q, %q or %q, not %q", RunsRest, RunsScript, RunsClauses, RunsOpaque, r.Kind)
	}
	if r.Skip < 0 {
		return invalid(at+".skip", "the number of operands before the command is not negative")
	}
	named := map[string][]string{
		"flag": {r.Flag}, "split": {r.Split}, "runAs": {r.RunAs}, "dir": {r.Dir}, "unset": {r.Unset},
		"shell": r.Shell, "nothing": r.Nothing, "placeholder": r.Placeholder,
	}
	for _, field := range []string{"flag", "split", "runAs", "dir", "unset", "shell", "nothing", "placeholder"} {
		for _, id := range named[field] {
			if id != "" && !s.hasOption(id) {
				return invalid(fmt.Sprintf("%s.%s", at, field), "the spec has no option %q", id)
			}
		}
	}
	return nil
}

func (s Spec) hasOption(id string) bool {
	for _, opt := range s.Options {
		if opt.ID == id {
			return true
		}
	}
	return false
}
