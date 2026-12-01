// Package kit is this tool's copy of the qsm-stack contracts: six outcomes with one exit code
// each, one JSON envelope, an error with a next step, and Run, which parses the arguments by the
// verbs the binary declares and writes one result. The tool owns this copy and may change it;
// qsm-stack judges the built binary from outside, never these files. Standard library only, so a
// library in the same module never inherits a dependency from it.
package kit

import (
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"strings"
)

// Code is one of the six outcomes.
type Code string

// The six outcomes. Each has one exit code and one reason.
const (
	OK      Code = "ok"
	Failed  Code = "failed"
	Usage   Code = "usage"
	Worse   Code = "worse"
	Missing Code = "missing"
	Blocked Code = "blocked"
)

type outcome struct {
	exit   int
	reason string
}

var outcomes = map[Code]outcome{
	OK:      {0, "the verb did what was asked"},
	Failed:  {1, "the verb ran and reports that the work did not succeed"},
	Usage:   {2, "the call itself was wrong: verb, flag, or argument"},
	Worse:   {3, "a comparison found the working state worse than its reference"},
	Missing: {4, "a prerequisite is absent: a tool, a file, a configuration"},
	Blocked: {5, "a policy refused the action"},
}

// Result is what a verb did: its code, a message for a person, warnings, and data for a program.
// A result that is not OK carries the one thing to do next as Data["next"].
type Result struct {
	Code     Code
	Message  string
	Warnings []string
	Data     map[string]any
}

// Error is a failure with its outcome code and the one thing to do next.
type Error struct {
	Code    Code
	Message string
	Next    string
}

func (e *Error) Error() string { return e.Message }

// Flag is one --name flag of a verb. A flag that Takes a value reads it from --name=value or from
// the next word; any other flag is true when given.
type Flag struct {
	Name  string
	Help  string
	Takes bool
}

// Call is what a verb is handed: the value of each flag given, by name, and the words left over.
type Call struct {
	Flags map[string]string
	Words []string
}

// Verb is one verb of the binary, as qsm.json declares it. A verb that takes no Words refuses a
// word after it, as one that declares no positional argument.
type Verb struct {
	Name    string
	Summary string
	Flags   []Flag
	Words   bool
	Run     func(call Call) (Result, error)
}

type envelope struct {
	Code     Code           `json:"code"`
	Exit     int            `json:"exit"`
	Reason   string         `json:"reason"`
	Message  string         `json:"message"`
	Warnings []string       `json:"warnings"`
	Data     map[string]any `json:"data"`
}

// Run parses argv, the arguments after the binary's name, runs the one verb they name, writes its
// one result, and returns the exit code. main passes the code to os.Exit, after every write has
// returned. With --json the result is one line of JSON on stdout.
func Run(bin string, verbs []Verb, argv []string, stdout, stderr io.Writer) int {
	asJSON := false
	words := make([]string, 0, len(argv))
	for _, word := range argv {
		if word == "--json" {
			asJSON = true
			continue
		}
		words = append(words, word)
	}
	result := checked(dispatch(bin, verbs, words, stderr))
	write := writeText
	if asJSON {
		write = writeJSON
	}
	if err := write(result, stdout, stderr); err != nil {
		return outcomes[Failed].exit
	}
	return outcomes[result.Code].exit
}

// checked is the result with a code of the six and its warnings as a list: a verb that returned
// another code is a defect, reported as one.
func checked(result Result) Result {
	if _, known := outcomes[result.Code]; !known {
		result = Result{
			Code:    Failed,
			Message: "a verb returned the unknown code '" + string(result.Code) + "'",
			Data:    map[string]any{"next": "return one of the six codes"},
		}
	}
	if result.Warnings == nil {
		result.Warnings = []string{}
	}
	return result
}

func dispatch(bin string, verbs []Verb, words []string, stderr io.Writer) Result {
	usage := func(message, help, call string) Result {
		// the help goes to stderr in both modes, so a person sees what the call should be
		if _, err := io.WriteString(stderr, "usage: "+message+"\n\n"+help); err != nil {
			return Result{Code: Failed, Message: err.Error(), Data: map[string]any{"next": "check where stderr goes"}}
		}
		return Result{Code: Usage, Message: message, Data: map[string]any{"next": "run " + call + " --help"}}
	}
	if len(words) == 0 {
		return usage("no verb given", helpOf(bin, verbs), bin)
	}
	if words[0] == "--help" {
		return Result{Code: OK, Message: strings.TrimSuffix(helpOf(bin, verbs), "\n")}
	}
	verb, found := find(verbs, words[0])
	if !found {
		return usage("unknown verb '"+words[0]+"'", helpOf(bin, verbs), bin)
	}
	call, err := parse(verb, words[1:])
	if errors.Is(err, errHelp) {
		return Result{Code: OK, Message: strings.TrimSuffix(verbHelp(bin, verb), "\n")}
	}
	if err != nil {
		return usage(err.Error(), verbHelp(bin, verb), bin+" "+verb.Name)
	}
	result, err := verb.Run(call)
	var known *Error
	if errors.As(err, &known) && known.Code == Usage {
		// a call the verb found wrong gets the verb's help, as one the parser found wrong does
		return usage(known.Message, verbHelp(bin, verb), bin+" "+verb.Name)
	}
	if err != nil {
		return fromError(bin, err)
	}
	return result
}

func find(verbs []Verb, name string) (Verb, bool) {
	for _, verb := range verbs {
		if verb.Name == name {
			return verb, true
		}
	}
	return Verb{}, false
}

var errHelp = errors.New("help asked")

// parse reads the words after the verb by its flags: an unknown flag, a flag that takes a value
// and has none, and a value given to a flag that takes none are each refused.
func parse(verb Verb, words []string) (Call, error) {
	call := Call{Flags: map[string]string{}, Words: []string{}}
	for at := 0; at < len(words); at++ {
		word := words[at]
		if word == "--" {
			call.Words = append(call.Words, words[at+1:]...)
			break
		}
		if !strings.HasPrefix(word, "--") {
			call.Words = append(call.Words, word)
			continue
		}
		if word == "--help" {
			return Call{}, errHelp
		}
		used, err := takeFlag(verb, words[at:], call.Flags)
		if err != nil {
			return Call{}, err
		}
		at += used - 1
	}
	if !verb.Words && len(call.Words) > 0 {
		return Call{}, errors.New(verb.Name + " takes no words, and was given '" + call.Words[0] + "'")
	}
	return call, nil
}

// takeFlag reads the flag that words starts with into flags, and returns how many words it used.
func takeFlag(verb Verb, words []string, flags map[string]string) (int, error) {
	name, value, hasValue := strings.Cut(strings.TrimPrefix(words[0], "--"), "=")
	flag, known := flagOf(verb, name)
	switch {
	case !known:
		return 0, errors.New("unknown flag --" + name + " for " + verb.Name)
	case flag.Takes && hasValue:
		flags[name] = value
		return 1, nil
	case flag.Takes && len(words) > 1:
		flags[name] = words[1]
		return 2, nil
	case flag.Takes:
		return 0, errors.New("--" + name + " needs a value")
	case hasValue:
		return 0, errors.New("--" + name + " takes no value")
	default:
		flags[name] = "true"
		return 1, nil
	}
}

func flagOf(verb Verb, name string) (Flag, bool) {
	for _, flag := range verb.Flags {
		if flag.Name == name {
			return flag, true
		}
	}
	return Flag{}, false
}

func helpOf(bin string, verbs []Verb) string {
	var b strings.Builder
	b.WriteString(bin + " <verb> [flags] [--json]\n\nverbs:\n")
	for _, verb := range verbs {
		b.WriteString("  " + verb.Name + "  " + verb.Summary + "\n")
	}
	return b.String()
}

func verbHelp(bin string, verb Verb) string {
	var b strings.Builder
	b.WriteString(bin + " " + verb.Name + ": " + verb.Summary + "\n\nflags:\n")
	for _, flag := range verb.Flags {
		value := ""
		if flag.Takes {
			value = " <value>"
		}
		b.WriteString("  --" + flag.Name + value + "  " + flag.Help + "\n")
	}
	b.WriteString("  --json  print one JSON envelope on stdout\n")
	return b.String()
}

// fromError turns a verb's error into its result: an *Error keeps its code and next step; any other
// error is a defect of the tool.
func fromError(bin string, err error) Result {
	var known *Error
	if errors.As(err, &known) {
		return Result{Code: known.Code, Message: known.Message, Data: map[string]any{"next": known.Next}}
	}
	return Result{
		Code:    Failed,
		Message: err.Error(),
		Data:    map[string]any{"next": "this is a defect of " + bin + ": report it with the call that showed it"},
	}
}

// writeJSON writes the result as one line of JSON on stdout.
func writeJSON(result Result, stdout, _ io.Writer) error {
	known := outcomes[result.Code]
	line, err := json.Marshal(envelope{
		Code:     result.Code,
		Exit:     known.exit,
		Reason:   known.reason,
		Message:  result.Message,
		Warnings: result.Warnings,
		Data:     result.Data,
	})
	if err != nil {
		return err
	}
	_, err = stdout.Write(append(line, '\n'))
	return err
}

// writeText writes an OK message on stdout; a failure, its next step and every warning on stderr.
func writeText(result Result, stdout, stderr io.Writer) error {
	var text strings.Builder
	for _, warning := range result.Warnings {
		text.WriteString("warning: " + warning + "\n")
	}
	if result.Code == OK {
		if result.Message != "" {
			if _, err := io.WriteString(stdout, result.Message+"\n"); err != nil {
				return err
			}
		}
		_, err := io.WriteString(stderr, text.String())
		return err
	}
	next, named := result.Data["next"].(string)
	body := string(result.Code) + ": " + result.Message + "\n"
	if named && next != "" {
		body += "next: " + next + "\n"
	}
	_, err := io.WriteString(stderr, body+text.String())
	return err
}

// Tool is a program this one needs on PATH, and the line that installs it.
type Tool struct {
	Name    string
	Install string
}

// Doctor reports whether every tool is on PATH: OK when each is, Missing with each install line as
// the next step when any is not. It starts no process.
func Doctor(bin string, tools []Tool) Result {
	rows := make([]map[string]any, 0, len(tools))
	var missing, installs []string
	for _, tool := range tools {
		_, err := exec.LookPath(tool.Name)
		rows = append(rows, map[string]any{"tool": tool.Name, "present": err == nil})
		if err != nil {
			missing = append(missing, tool.Name)
			installs = append(installs, tool.Install)
		}
	}
	if len(missing) == 0 {
		return Result{Code: OK, Message: bin + ": healthy", Data: map[string]any{"tools": rows}}
	}
	return Result{
		Code:    Missing,
		Message: bin + ": not on PATH: " + strings.Join(missing, ", "),
		Data:    map[string]any{"tools": rows, "next": strings.Join(installs, "; ")},
	}
}
