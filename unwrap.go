package shellast

import (
	"path"
	"slices"
	"strings"
)

// wrapperSpec finds the spec of a program that runs another command.
func (a *analyzer) wrapperSpec(program arg) (Spec, bool) {
	if program.Kind != Literal {
		return Spec{}, false
	}
	spec, ok := a.specs.find(program.Text)
	return spec, ok && spec.Runs != nil
}

// head is a wrapper's own part of a command: its options, and where its command starts.
type head struct {
	b     *builder
	spec  Spec
	args  []arg
	rest  int               // index in args of the first word of the command, or len(args)
	env   map[string]Value  // NAME=VALUE words before the command
	last  map[string]arg    // the word that gave each option its last value
	first map[string]arg    // the word that gave each option its first value
	at    map[string][2]int // for each option, the range of args its first use took
	// unsure: a word of the wrapper's own part is not fixed by the text, so the place where its
	// command starts is not known. Such a word may expand to nothing or to several words.
	unsure bool
}

func (a *analyzer) readHead(span Span, env map[string]Value, spec Spec, args []arg) *head {
	h := &head{
		spec: spec, args: args, rest: len(args),
		env: map[string]Value{}, last: map[string]arg{}, first: map[string]arg{}, at: map[string][2]int{},
	}
	h.b = newBuilder(a, span, env, args)
	h.b.exec.Program = path.Base(args[0].Text)
	w := &words{b: h.b, spec: spec, args: args[1:], head: h}
	for w.i = 0; w.i < len(w.args); w.i++ {
		w.start = w.i
		w.word(w.args[w.i])
	}
	return h
}

// own is called for each operand of a wrapper. It reports whether the operand is still the
// wrapper's own: an operand to skip or an assignment. The first other operand starts the command.
func (h *head) own(w *words, v arg) bool {
	r := h.spec.Runs
	if r.Assignments && v.Kind == Literal && (v.Text == "-" || strings.Contains(v.Text, "=")) {
		if name, value, isAssignment := strings.Cut(v.Text, "="); isAssignment {
			h.env[name] = Value{Kind: Literal, Text: value}
		}
		return true
	}
	if len(h.b.exec.Operands) < r.Skip {
		h.unsure = h.unsure || v.Kind != Literal
		h.b.operand(v)
		return true
	}
	h.rest = w.i + 1
	w.i = len(w.args)
	return false
}

func (h *head) has(ids ...string) bool {
	for _, id := range ids {
		if _, ok := h.b.exec.Options[id]; ok && id != "" {
			return true
		}
	}
	return false
}

// broken reports whether the wrapper's own part could not be read, so the place where its
// command starts is not known.
func (h *head) broken() bool {
	return h.unsure || slices.ContainsFunc(h.b.exec.Reasons, func(r Reason) bool {
		return r.Code == UnknownOption || r.Code == AmbiguousAbbrev || r.Code == MissingValue
	})
}

func (h *head) value(id string) *Value {
	use, ok := h.b.exec.Options[id]
	if !ok || len(use.Values) == 0 {
		return nil
	}
	return &use.Values[len(use.Values)-1]
}

// via is the wrapper as the executions under it name it.
func (h *head) via() Via {
	r := h.spec.Runs
	v := Via{Program: h.b.exec.Program, RunAs: h.value(r.RunAs), Dir: h.value(r.Dir)}
	if len(h.env) > 0 {
		v.Env = h.env
	}
	for _, name := range h.b.exec.Options[r.Unset].Values {
		v.Unset = append(v.Unset, name.Text)
	}
	return v
}

func (a *analyzer) unwrap(span Span, env map[string]Value, spec Spec, args []arg) {
	if a.depth >= maxFunctionDepth {
		a.opaque(span, env, args, OpaqueScript, AtProgram, args[0])
		return
	}
	a.depth++
	defer func() { a.depth-- }()
	switch spec.Runs.Kind {
	case RunsOpaque:
		a.opaque(span, env, args, OpaqueScript, AtProgram, args[0])
	case RunsClauses:
		a.clauses(span, env, spec, args)
	case RunsRest, RunsScript:
		a.nested(span, env, spec, args)
	}
}

// opaque reports a place where something runs that the text does not fix.
func (a *analyzer) opaque(span Span, env map[string]Value, args []arg, code ReasonCode, at Place, v arg) {
	b := newBuilder(a, span, env, args)
	b.exec.Program = path.Base(args[0].Text)
	b.opaque = true
	b.reason(code, at, v)
	a.emit(b)
}

func (a *analyzer) nested(span Span, env map[string]Value, spec Spec, args []arg) {
	h := a.readHead(span, env, spec, args)
	r := spec.Runs
	via := h.via()
	switch {
	case h.has(r.Split):
		// The program replaces the option by the words of its string and reads its arguments
		// again, so nothing read after the option holds yet.
		a.split(span, env, h)
	case h.broken():
		h.b.exec.Program = ""
		h.b.exec.Via = append(h.b.exec.Via, via)
		h.b.opaque = true
		a.emit(h.b)
	case h.has(r.Nothing...):
		a.emit(h.b)
	case r.Kind == RunsScript || h.has(r.Shell...):
		a.scriptOf(span, env, h, via)
	case h.rest >= len(args):
		a.alone(span, env, h, via)
	default:
		a.inner(span, h, via, args[h.rest:])
	}
}

// alone handles a wrapper that was given no command.
func (a *analyzer) alone(span Span, env map[string]Value, h *head, via Via) {
	r := h.spec.Runs
	switch {
	case a.more != nil:
		// Words from outside the text follow, and they would be the command.
		a.more = nil
		a.opaque(span, env, h.args, OpaqueScript, AtProgram, h.args[0])
	case r.Default != "":
		// The program runs a command of its own when given none, as xargs runs echo.
		program := arg{Value: Value{Kind: Literal, Text: r.Default}, span: h.args[0].span, raw: h.args[0].raw}
		a.inner(span, h, via, []arg{program})
	default:
		a.emit(h.b)
	}
}

// inner reports the command a wrapper runs as words.
func (a *analyzer) inner(span Span, h *head, via Via, command []arg) {
	r := h.spec.Runs
	marked := false
	for _, id := range r.Placeholder {
		if !h.has(id) {
			continue
		}
		mark := "{}"
		if v := h.value(id); v != nil && v.Text != "" {
			mark = v.Text
		}
		command, marked = replaced(command, mark), true
	}
	how := external
	if r.Inline {
		how = noFunctions
	}
	a.via = append(a.via, via)
	if r.Appends && !marked {
		a.more = &h.args[0]
	}
	a.run(span, map[string]Value{}, command, how)
	a.more = nil
	a.via = a.via[:len(a.via)-1]
}

// replaced marks every word that holds the placeholder as not fixed by the text.
func replaced(command []arg, mark string) []arg {
	out := slices.Clone(command)
	for i, v := range out {
		if v.Kind == Literal && strings.Contains(v.Text, mark) {
			out[i].Value = Value{Kind: DynamicValue, Text: v.raw}
		}
	}
	return out
}

// split handles a wrapper that splits one string into words itself, as env -S does. The words
// take the place of the option, and the wrapper reads the whole result again as its arguments.
func (a *analyzer) split(span Span, env map[string]Value, h *head) {
	id := h.spec.Runs.Split
	from, place := h.first[id], h.at[id]
	words, ok := []Value(nil), false
	if from.Kind == Literal {
		words, ok = splitEnv(from.Text)
	}
	if !ok {
		a.opaque(span, env, h.args, OpaqueScript, AtScript, from)
		return
	}
	again := slices.Clone(h.args[:place[0]])
	for _, w := range words {
		again = append(again, arg{Value: w, span: from.span, raw: from.raw})
	}
	again = append(again, h.args[place[1]:]...)
	a.unwrap(span, env, h.spec, again)
}

// scriptOf finds the script a wrapper hands to a shell and reports what it runs.
func (a *analyzer) scriptOf(span Span, env map[string]Value, h *head, via Via) {
	r := h.spec.Runs
	script, found := h.script()
	switch {
	case !found && r.Stdin || !found && h.has(r.Shell...):
		a.unread(span, env, h, StdinScript, h.args[0])
	case !found:
		a.emit(h.b)
	case script.Kind != Literal:
		a.unread(span, env, h, OpaqueScript, script)
	default:
		a.script(span, env, h, via, script)
	}
}

// unread reports a script that the text does not fix. When the script runs in the shell of the
// text itself, nothing that shell knew is known afterwards.
func (a *analyzer) unread(span Span, env map[string]Value, h *head, code ReasonCode, v arg) {
	a.opaque(span, env, h.args, code, AtScript, v)
	if !h.spec.Runs.Fresh {
		a.sourced(nil)
	}
}

// script is the word that holds the script, when the command has one.
func (h *head) script() (arg, bool) {
	r := h.spec.Runs
	rest := h.args[min(h.rest, len(h.args)):]
	if r.Join || h.has(r.Shell...) {
		return joined(rest)
	}
	if v, ok := h.last[r.Flag]; ok {
		return v, true
	}
	if len(rest) == 0 {
		return arg{}, false
	}
	if h.has(r.Flag) {
		return rest[0], true
	}
	// A shell given a file runs that file: its text is not in the command.
	file := rest[0]
	file.Value = Value{Kind: DynamicValue, Text: file.raw}
	return file, true
}

// joined is the script a program builds by joining words with spaces.
func joined(words []arg) (arg, bool) {
	if len(words) == 0 {
		return arg{}, false
	}
	out := arg{Value: Value{Kind: Literal}, span: Span{Start: words[0].span.Start, End: words[len(words)-1].span.End}}
	texts, raws := make([]string, 0, len(words)), make([]string, 0, len(words))
	for _, w := range words {
		if w.Kind != Literal {
			out.Kind = DynamicValue
		}
		texts, raws = append(texts, w.Text), append(raws, w.raw)
	}
	out.raw = strings.Join(raws, " ")
	out.Text = strings.Join(texts, " ")
	if out.Kind != Literal {
		out.Text = out.raw
	}
	return out, true
}

// script parses the text of a nested script and walks it under the wrapper.
func (a *analyzer) script(span Span, env map[string]Value, h *head, via Via, script arg) {
	file, err := parse(script.Text, a.shell)
	if err != nil {
		a.unread(span, env, h, OpaqueScript, script)
		return
	}
	src, outer, st := a.src, a.outer, a.st
	a.src, a.outer = script.Text, &script.span
	if h.spec.Runs.Fresh {
		a.st = newState(nil)
	}
	a.via = append(a.via, via)
	a.stmts(file.Stmts)
	a.via = a.via[:len(a.via)-1]
	a.src, a.outer = src, outer
	if h.spec.Runs.Fresh {
		a.st = st
	}
}

// clauses reports a program whose commands stand between a start word and a terminator, as find
// does. The program itself is reported too: it does work of its own.
func (a *analyzer) clauses(span Span, env map[string]Value, spec Spec, args []arg) {
	appended := a.more != nil
	b := newBuilder(a, span, env, args)
	b.exec.Program = path.Base(args[0].Text)
	b.unspecified(args[1:])
	a.emit(b)
	if appended {
		// Words from outside the text follow, and they may hold a clause.
		a.opaque(span, env, args, OpaqueScript, AtScript, args[0])
	}
	for i := 1; i < len(args); i++ {
		switch a.clauseWord(spec, args, i) {
		case skipNext:
			i++
		case unknownWord:
			a.opaque(span, env, args, OpaqueScript, AtScript, args[i])
		case startWord:
			i = a.clause(span, env, args, i)
		case plainWord:
		}
	}
}

// clause reports the command of the clause that starts at args[start] and returns the index of
// the word that ends it.
func (a *analyzer) clause(span Span, env map[string]Value, args []arg, start int) int {
	end := clauseEnd(args, start+1)
	complete := end > start+1 && end < len(args)
	if !complete || slices.ContainsFunc(args[start+1:end], dynamic) {
		// A clause without a command or an end, or with a word that may be its end.
		a.opaque(span, env, args, OpaqueScript, AtScript, args[start])
	}
	if complete {
		a.via = append(a.via, Via{Program: path.Base(args[0].Text)})
		a.run(span, map[string]Value{}, replaced(args[start+1:end], "{}"), external)
		a.via = a.via[:len(a.via)-1]
	}
	return end
}

type clauseKind int

const (
	plainWord clauseKind = iota
	startWord
	skipNext
	unknownWord
)

func dynamic(v arg) bool { return v.Kind != Literal }

// clauseWord says what a word of find outside a clause is: the start of a clause, a test that
// takes the next word as its value, a word that may be either, or a plain word.
func (a *analyzer) clauseWord(spec Spec, args []arg, i int) clauseKind {
	v := args[i]
	starts := func(w arg) bool { return w.Kind == Literal && slices.Contains(spec.Runs.Starts, w.Text) }
	switch {
	case v.Kind != Literal:
		// A word the text does not fix may be a start word, or a whole clause. It is harmless
		// only when it is one quoted word and nothing after it could end a clause.
		if !oneWord(v) || clauseEnd(args, i+1) < len(args) {
			return unknownWord
		}
	case starts(v):
		return startWord
	case findValue[v.Text]:
		return skipNext
	case unknownTest(v.Text) && i+1 < len(args) && starts(args[i+1]):
		// A test this package does not know may take the next word, which then looks like a
		// start word without being one.
		return unknownWord
	}
	return plainWord
}

// unknownTest reports a word of find that looks like a test or an action and is in neither list.
func unknownTest(text string) bool {
	return strings.HasPrefix(text, "-") && len(text) > 1 && !findPlain[text]
}

// findValue holds the tests and options of GNU find that take the next word as their value.
var findValue = set(
	"-amin", "-anewer", "-atime", "-cmin", "-cnewer", "-context", "-ctime", "-fls", "-fprint", "-fprint0",
	"-fstype", "-gid", "-group", "-ilname", "-iname", "-inum", "-ipath", "-iregex", "-iwholename", "-links",
	"-lname", "-maxdepth", "-mindepth", "-mmin", "-mtime", "-name", "-newer", "-path", "-perm", "-printf",
	"-regex", "-regextype", "-samefile", "-size", "-type", "-uid", "-used", "-user", "-wholename", "-xtype",
	"-files0-from", "-D", "-O",
)

// findPlain holds the tests, actions and operators of GNU find that take no value.
var findPlain = set(
	"-delete", "-depth", "-d", "-daystart", "-empty", "-executable", "-false", "-follow", "-help",
	"-ignore_readdir_race", "-ls", "-mount", "-noignore_readdir_race", "-noleaf", "-nogroup", "-nouser",
	"-nowarn", "-print", "-print0", "-prune", "-quit", "-readable", "-true", "-version", "-warn",
	"-writable", "-xdev", "-a", "-and", "-o", "-or", "-not", "-E", "-H", "-L", "-P",
)

func set(names ...string) map[string]bool {
	out := make(map[string]bool, len(names))
	for _, name := range names {
		out[name] = true
	}
	return out
}

// oneWord reports whether a word that the text does not fix is still exactly one word: it is
// written inside double quotes from end to end and holds no list such as "$@".
func oneWord(v arg) bool {
	quoted := len(v.raw) >= 2 && strings.HasPrefix(v.raw, `"`) && strings.HasSuffix(v.raw, `"`)
	return quoted && !strings.Contains(v.raw, "@")
}

// clauseEnd is the index of the word that ends a clause that starts at from: a `;`, or a `+`
// that follows `{}`. It is len(args) when the clause is not ended.
func clauseEnd(args []arg, from int) int {
	for i := from; i < len(args); i++ {
		if args[i].Kind != Literal {
			continue
		}
		if args[i].Text == ";" || (args[i].Text == "+" && i > from && args[i-1].Kind == Literal && args[i-1].Text == "{}") {
			return i
		}
	}
	return len(args)
}
