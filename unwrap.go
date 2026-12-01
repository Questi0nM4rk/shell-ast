package shellast

import (
	"path"
	"regexp"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

var assignment = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)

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
	b    *builder
	spec Spec
	args []arg
	rest int              // index in args of the first word of the command, or len(args)
	env  map[string]Value // NAME=VALUE words before the command
	last map[string]arg   // the word that gave each option its last value
}

func (a *analyzer) readHead(span Span, env map[string]Value, spec Spec, args []arg) *head {
	h := &head{spec: spec, args: args, rest: len(args), env: map[string]Value{}, last: map[string]arg{}}
	h.b = newBuilder(a, span, env, args)
	h.b.exec.Program = path.Base(args[0].Text)
	w := &words{b: h.b, spec: spec, args: args[1:], head: h}
	for w.i = 0; w.i < len(w.args); w.i++ {
		w.word(w.args[w.i])
	}
	return h
}

// command is called for each operand of a wrapper. It reports whether the operand is still the
// wrapper's own: an operand to skip or an assignment. The first other operand starts the command.
func (h *head) own(w *words, v arg) bool {
	r := h.spec.Runs
	if r.Assignments && v.Kind == Literal && assignment.MatchString(v.Text) {
		name, value, _ := strings.Cut(v.Text, "=")
		h.env[name] = Value{Kind: Literal, Text: value}
		return true
	}
	if len(h.b.exec.Operands) < r.Skip {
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

// broken reports whether the wrapper's own options could not be read, so the place where its
// command starts is not known.
func (h *head) broken() bool {
	return slices.ContainsFunc(h.b.exec.Reasons, func(r Reason) bool {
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
	case h.broken():
		h.b.exec.Program = ""
		h.b.exec.Via = append(h.b.exec.Via, via)
		h.b.opaque = true
		a.emit(h.b)
	case h.has(r.Nothing...):
		a.emit(h.b)
	case h.has(r.Split):
		a.split(span, env, h)
	case r.Kind == RunsScript || h.has(r.Shell...):
		a.scriptOf(span, env, h, via)
	case h.rest >= len(args):
		a.emit(h.b)
	default:
		a.inner(span, h, via, args[h.rest:])
	}
}

// inner reports the command a wrapper runs as words.
func (a *analyzer) inner(span Span, h *head, via Via, command []arg) {
	r := h.spec.Runs
	for _, id := range r.Placeholder {
		if mark := h.value(id); mark != nil && mark.Text != "" {
			command = replaced(command, mark.Text)
		}
	}
	a.via = append(a.via, via)
	if r.Appends && !h.has(r.Placeholder...) {
		a.more = &h.args[0]
	}
	a.run(span, map[string]Value{}, command)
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
// replace the option, and the wrapper reads the result again as its own arguments.
func (a *analyzer) split(span Span, env map[string]Value, h *head) {
	from := h.last[h.spec.Runs.Split]
	words, ok := []Value(nil), false
	if from.Kind == Literal {
		words, ok = splitEnv(from.Text)
	}
	if !ok {
		a.opaque(span, env, h.args, OpaqueScript, AtScript, from)
		return
	}
	again := []arg{h.args[0]}
	for _, w := range words {
		again = append(again, arg{Value: w, span: from.span, raw: from.raw})
	}
	again = append(again, h.args[h.rest:]...)
	spec := h.spec
	runs := *spec.Runs
	runs.Split = ""
	spec.Runs = &runs
	a.nested(span, env, spec, again)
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
		a.st.forgetAll()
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
	src, outer, st, funcs := a.src, a.outer, a.st, a.funcs
	a.src, a.outer = script.Text, &script.span
	if h.spec.Runs.Fresh {
		a.st, a.funcs = newState(nil), map[string]*syntax.FuncDecl{}
	}
	a.via = append(a.via, via)
	a.stmts(file.Stmts)
	a.via = a.via[:len(a.via)-1]
	a.src, a.outer = src, outer
	if h.spec.Runs.Fresh {
		a.st, a.funcs = st, funcs
	}
}

// clauses reports a program whose commands stand between a start word and ; or +, as find does.
// The program itself is reported too: it does work of its own.
func (a *analyzer) clauses(span Span, env map[string]Value, spec Spec, args []arg) {
	b := newBuilder(a, span, env, args)
	b.exec.Program = path.Base(args[0].Text)
	b.unspecified(args[1:])
	a.emit(b)
	via := Via{Program: b.exec.Program}
	for i := 1; i < len(args); i++ {
		if args[i].Kind != Literal || !slices.Contains(spec.Runs.Starts, args[i].Text) {
			continue
		}
		end := i + 1
		for end < len(args) && !terminator(args[end]) {
			end++
		}
		if end == i+1 || end == len(args) {
			a.opaque(span, env, args, OpaqueScript, AtScript, args[i])
			return
		}
		a.via = append(a.via, via)
		a.run(span, map[string]Value{}, replaced(args[i+1:end], "{}"))
		a.via = a.via[:len(a.via)-1]
		i = end
	}
}

func terminator(v arg) bool {
	return v.Kind == Literal && (v.Text == ";" || v.Text == "+")
}
