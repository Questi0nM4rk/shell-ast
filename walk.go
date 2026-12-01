package shellast

import (
	"errors"
	"path"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

// maxTextBytes is the largest text a call reads, counted in bytes as given.
const maxTextBytes = 1 << 20

// maxFunctionDepth stops a function that calls itself.
const maxFunctionDepth = 10

// analyzer walks one parsed text in the order the shell would run it.
type analyzer struct {
	src   string
	shell string
	posix bool
	out   []Execution
	ctx   Context
	io    []*syntax.Redirect
	depth int
	steps int
	st    state
	specs specSet
	via   []Via
	// outer is set while the text of a nested script is walked: every span reported from it is
	// the span of the word that held the script.
	outer *Span
	// more is set by a wrapper that adds operands the text does not hold, for the next execution.
	more *arg
	// unsure counts the parts being walked that may or may not run.
	unsure int
	// probes counts the trial walks of loop bodies in progress.
	probes int
	// frames holds, for each function being walked, the variables it declared local.
	frames []*frame
}

func parse(text, shell string) (*syntax.File, error) {
	variants := map[string]syntax.LangVariant{"bash": syntax.LangBash, "posix": syntax.LangPOSIX}
	variant, ok := variants[shell]
	if !ok {
		return nil, &Error{
			Code:    ShellUnsupported,
			Message: "shell " + quote(shell) + " is not supported; use bash or posix",
		}
	}
	if len(text) > maxTextBytes {
		return nil, &Error{Code: ParseSize, Message: "the text is larger than 1 MiB"}
	}
	file, err := syntax.NewParser(syntax.Variant(variant)).Parse(strings.NewReader(text), "")
	if err != nil {
		var perr syntax.ParseError
		if errors.As(err, &perr) {
			return nil, &Error{
				Code: ParseSyntax, Line: int(perr.Pos.Line()), Column: int(perr.Pos.Col()),
				Message: perr.Text,
			}
		}
		return nil, &Error{Code: ParseSyntax, Message: err.Error()}
	}
	return file, nil
}

// stmts walks statements in order and gives the status of the last one.
func (a *analyzer) stmts(list []*syntax.Stmt) status {
	last := okStatus
	for _, s := range list {
		last = a.stmt(s)
	}
	return last
}

func (a *analyzer) stmt(s *syntax.Stmt) status {
	saved, savedIO := a.ctx, a.io
	a.io = append(a.io[:len(a.io):len(a.io)], s.Redirs...)
	var result status
	if s.Background {
		a.ctx.Background = true
		a.isolated(func() { a.cmd(s.Cmd) })
		result = okStatus
	} else {
		result = a.cmd(s.Cmd)
	}
	for _, r := range s.Redirs {
		for _, w := range []*syntax.Word{r.Word, r.Hdoc} {
			a.wordSubsts(w)
			if w != nil {
				a.effects(w)
			}
		}
	}
	a.ctx, a.io = saved, savedIO
	if len(s.Redirs) > 0 {
		// A redirect can fail, and then the command does not run with the status the text shows.
		return unknownStatus
	}
	if s.Negated && result.known {
		result.ok = !result.ok
	}
	return result
}

func (a *analyzer) cmd(c syntax.Command) status {
	switch c := c.(type) {
	case *syntax.CallExpr:
		return a.call(c)
	case *syntax.BinaryCmd:
		return a.binary(c)
	case *syntax.IfClause:
		return a.ifClause(c)
	case *syntax.WhileClause:
		return a.whileClause(c)
	case *syntax.ForClause:
		return a.forClause(c)
	case *syntax.CaseClause:
		a.wordSubsts(c.Word)
		a.effects(c.Word)
		for _, item := range c.Items {
			for _, pattern := range item.Patterns {
				a.wordSubsts(pattern)
				a.effects(pattern)
			}
			a.maybe(item.Stmts, a.originOf(StateUnknown, c.Word))
		}
		return unknownStatus
	default:
		return a.otherCmd(c)
	}
}

func (a *analyzer) otherCmd(c syntax.Command) status {
	switch c := c.(type) {
	case *syntax.Subshell:
		saved := a.ctx
		a.ctx.Subshell = true
		var result status
		a.isolated(func() { result = a.stmts(c.Stmts) })
		a.ctx = saved
		return result
	case *syntax.Block:
		return a.stmts(c.Stmts)
	case *syntax.FuncDecl:
		if c.Name != nil && c.Body != nil {
			a.st.funcs[c.Name.Value] = function{decl: c, src: a.src, outer: a.outer}
		}
		return okStatus
	case *syntax.TimeClause:
		if c.Stmt != nil {
			return a.stmt(c.Stmt)
		}
		return okStatus
	case *syntax.CoprocClause:
		a.isolated(func() { a.stmt(c.Stmt) })
		return okStatus
	case *syntax.DeclClause:
		return a.declare(c)
	default:
		a.nodeSubsts(c)
		a.effects(c)
		return unknownStatus
	}
}

// nodeSubsts reports the commands of every substitution inside a node, in text order.
func (a *analyzer) nodeSubsts(node syntax.Node) {
	if node == nil {
		return
	}
	syntax.Walk(node, func(n syntax.Node) bool {
		switch n := n.(type) {
		case *syntax.CmdSubst:
			a.substitution(n.Stmts)
			return false
		case *syntax.ProcSubst:
			a.substitution(n.Stmts)
			return false
		}
		return true
	})
}

func (a *analyzer) wordSubsts(w *syntax.Word) {
	if w != nil {
		a.nodeSubsts(w)
	}
}

func (a *analyzer) substitution(list []*syntax.Stmt) {
	saved, savedIO := a.ctx, a.io
	a.ctx.Substitution = true
	a.io = nil
	a.isolated(func() { a.stmts(list) })
	a.ctx, a.io = saved, savedIO
}

// arg is one word of a command with its place in the text, and the places where a variable it
// needs stopped being fixed.
type arg struct {
	Value
	span    Span
	raw     string
	origins []origin
}

// report is the span a reason or an execution names for a range of the text being walked.
func (a *analyzer) report(from, to syntax.Pos) Span {
	if a.outer != nil {
		return *a.outer
	}
	return Span{Start: int(from.Offset()), End: int(to.Offset())}
}

func (a *analyzer) span(n syntax.Node) Span { return a.report(n.Pos(), n.End()) }

func (a *analyzer) raw(n syntax.Node) string {
	return a.src[n.Pos().Offset():n.End().Offset()]
}

// args are the words of a command after the shell has split and expanded them.
func (a *analyzer) args(words []*syntax.Word) []arg {
	out := make([]arg, 0, len(words))
	for _, w := range words {
		span, raw, origins := a.span(w), a.raw(w), a.origins(w)
		for _, v := range a.fields(w) {
			out = append(out, arg{Value: v, span: span, raw: raw, origins: origins})
		}
		a.effects(w)
	}
	return out
}

func (a *analyzer) call(c *syntax.CallExpr) status {
	if len(c.Args) == 0 {
		return a.assigns(c.Assigns)
	}
	args := a.args(c.Args)
	if len(args) == 0 {
		// Every word expanded to nothing: the assignments are the whole command and stay.
		a.callSubsts(c)
		a.apply(c.Assigns)
		return unknownStatus
	}
	// A command is reported before the substitutions in its words, as the text has them. The
	// body of a function is the exception: it can change what the substitutions would see, and
	// they run before it.
	_, isFunction := a.st.funcs[args[0].Text]
	isFunction = isFunction && args[0].Kind == Literal
	if isFunction {
		a.callSubsts(c)
	}
	result := a.prefixed(c, args)
	if !isFunction {
		a.callSubsts(c)
	}
	return result
}

// prefixed runs a command with the assignments written before it. For a program they are its
// environment. For a function, eval and a sourced file they hold while it runs. Before a POSIX
// special builtin they stay. Before a word that may expand to nothing they may stay.
func (a *analyzer) prefixed(c *syntax.CallExpr, args []arg) status {
	span, program := a.span(c), args[0]
	if len(c.Assigns) == 0 {
		return a.run(span, map[string]Value{}, args, inShell)
	}
	env := a.prefix(c)
	switch {
	case program.Kind != Literal:
		result := a.run(span, env, args, inShell)
		for _, as := range c.Assigns {
			a.lost(as.Name.Value, origin{code: StateUnknown, span: program.span, text: program.raw})
		}
		return result
	case a.posix && specialBuiltins[program.Text]:
		a.apply(c.Assigns)
		return a.run(span, map[string]Value{}, args, inShell)
	case a.runsHere(program.Text):
		before := a.st.clone()
		a.apply(c.Assigns)
		result := a.run(span, env, args, inShell)
		for _, as := range c.Assigns {
			a.st.restore(as.Name.Value, before)
		}
		return result
	}
	return a.run(span, env, args, inShell)
}

// runsHere reports a command name that runs text in the shell of the command line itself: a
// function, or a builtin that reads a script.
func (a *analyzer) runsHere(name string) bool {
	_, isFunction := a.st.funcs[name]
	return isFunction || name == "eval" || name == "source" || name == "."
}

// prefix is the variables a command sets for itself alone.
func (a *analyzer) prefix(c *syntax.CallExpr) map[string]Value {
	env := map[string]Value{}
	for _, as := range c.Assigns {
		value := Value{Kind: Literal}
		if as.Value != nil {
			value = a.single(as.Value)
		}
		env[as.Name.Value] = value
	}
	return env
}

// dispatch says how a command is looked up.
type dispatch int

const (
	// inShell: the shell of the text runs the command: a function, a builtin or a program.
	inShell dispatch = iota
	// noFunctions: a builtin or a program, as `command` and `builtin` look it up.
	noFunctions
	// external: a program only, as a wrapper such as env or sudo runs it.
	external
)

// run reports one command given as words: a function body, a builtin, the command a wrapper
// runs, or the command itself.
func (a *analyzer) run(span Span, env map[string]Value, args []arg, how dispatch) status {
	if how == inShell && a.replaced(span, env, args) {
		return unknownStatus
	}
	result, silent := unknownStatus, false
	if how != external {
		result, silent = a.builtin(args)
	}
	if silent {
		return result
	}
	if spec, ok := a.wrapperSpec(args[0]); ok {
		a.unwrap(span, env, spec, args)
		return unknownStatus
	}
	b := newBuilder(a, span, env, args)
	b.command(args)
	a.emit(b)
	return result
}

// replaced handles a command name that the shell does not look up as a program: an alias, whose
// text this package does not expand, and a function the text defines.
func (a *analyzer) replaced(span Span, env map[string]Value, args []arg) bool {
	if args[0].Kind != Literal {
		return false
	}
	fn, isFunction := a.st.funcs[args[0].Text]
	switch {
	case a.st.aliasAny, a.st.aliases[args[0].Text], isFunction && (fn.unsure || a.depth >= maxFunctionDepth):
		a.opaque(span, env, args, StateUnknown, AtProgram, args[0])
	case isFunction:
		a.callFunction(fn)
	default:
		return false
	}
	return true
}

func (a *analyzer) emit(b *builder) {
	if a.more != nil {
		index := len(b.exec.Operands)
		b.reason(DynamicWord, AtOperand, *a.more).Index = &index
		a.more = nil
	}
	a.out = append(a.out, b.finish())
	a.steps++
}

func (a *analyzer) callSubsts(c *syntax.CallExpr) {
	for _, as := range c.Assigns {
		a.wordSubsts(as.Value)
	}
	for _, w := range c.Args {
		a.wordSubsts(w)
	}
}

// frame is one call of a function: the variables it declared local, and how many parts that
// may not run were open when the call began.
type frame struct {
	unsure int
	locals []local
}

// local is a variable a function declared for itself. It is sure when the declaration ran for
// certain.
type local struct {
	name string
	sure bool
}

// callFunction walks the body of a function the text defines, in the text it was defined in.
// What the body declares local does not reach the caller.
func (a *analyzer) callFunction(fn function) {
	before := a.st.clone()
	ctx, src, outer := a.ctx, a.src, a.outer
	a.ctx.Function = true
	a.src = fn.src
	if a.outer == nil {
		a.outer = fn.outer
	}
	call := &frame{unsure: a.unsure}
	a.frames = append(a.frames, call)
	a.depth++
	a.stmt(fn.decl.Body)
	a.depth--
	a.frames = a.frames[:len(a.frames)-1]
	a.ctx, a.src, a.outer = ctx, src, outer
	for _, l := range call.locals {
		if l.sure {
			a.st.restore(l.name, before)
		} else {
			a.st.forget(l.name)
		}
	}
}

// declare handles declare, local, export, readonly and typeset. The builtin is reported, and
// its assignments are applied. An attribute changes what an assignment stores, and a name
// reference changes which variable it reaches.
func (a *analyzer) declare(c *syntax.DeclClause) status {
	attributes := ""
	args := []arg{{Value: Value{Kind: Literal, Text: c.Variant.Value}, span: a.span(c.Variant), raw: c.Variant.Value}}
	for _, as := range c.Args {
		a.assignSubsts(as)
		if as.Naked && as.Name == nil && as.Value != nil {
			attributes += as.Value.Lit()
		}
		args = append(args, arg{Value: Value{Kind: DynamicValue, Text: a.raw(as)}, span: a.span(as), raw: a.raw(as)})
	}
	b := newBuilder(a, a.span(c), map[string]Value{}, args)
	b.command(args)
	a.emit(b)
	if strings.Contains(attributes, "n") {
		a.st.nameref = true
	}
	a.scope(c, attributes)
	if !strings.ContainsAny(attributes, "inaAluc") {
		return a.apply(c.Args)
	}
	for _, as := range c.Args {
		if as.Name != nil {
			a.st.attrs[as.Name.Value] = true
			a.forget(as.Name.Value)
		}
	}
	return unknownStatus
}

// scope records the variables a declaration makes local to the function being walked.
func (a *analyzer) scope(c *syntax.DeclClause, attributes string) {
	makesLocal := c.Variant.Value == "local" || c.Variant.Value == "declare" || c.Variant.Value == "typeset"
	if len(a.frames) == 0 || !makesLocal || strings.Contains(attributes, "g") {
		return
	}
	call := a.frames[len(a.frames)-1]
	for _, as := range c.Args {
		if as.Name != nil {
			call.locals = append(call.locals, local{name: as.Name.Value, sure: a.unsure == call.unsure})
		}
	}
}

// builder collects one execution.
type builder struct {
	a      *analyzer
	exec   Execution
	opaque bool
	nospec bool
}

func newBuilder(a *analyzer, span Span, env map[string]Value, args []arg) *builder {
	b := &builder{a: a, exec: Execution{
		Subcommand: []string{},
		Options:    map[string]OptionUse{},
		Operands:   []Value{},
		Argv:       make([]Value, 0, len(args)),
		Via:        append([]Via{}, a.via...),
		IO:         IO{Reads: []Value{}, Writes: []Value{}, Appends: []Value{}},
		Env:        env,
		Context:    a.ctx,
		Reasons:    []Reason{},
		Span:       Span{Start: args[0].span.Start, End: span.End},
	}}
	for _, v := range args {
		b.exec.Argv = append(b.exec.Argv, v.Value)
	}
	for _, r := range a.io {
		b.redirect(r)
	}
	return b
}

func (b *builder) redirect(r *syntax.Redirect) {
	if r.Word == nil {
		return
	}
	v := b.a.single(r.Word)
	switch r.Op {
	case syntax.RdrOut, syntax.RdrClob, syntax.RdrAll, syntax.RdrAllClob:
		b.exec.IO.Writes = append(b.exec.IO.Writes, v)
	case syntax.AppOut, syntax.AppAll, syntax.AppClob, syntax.AppAllClob:
		b.exec.IO.Appends = append(b.exec.IO.Appends, v)
	case syntax.RdrIn:
		b.exec.IO.Reads = append(b.exec.IO.Reads, v)
	case syntax.RdrInOut:
		b.exec.IO.Reads = append(b.exec.IO.Reads, v)
		b.exec.IO.Writes = append(b.exec.IO.Writes, v)
	case syntax.DplIn, syntax.DplOut, syntax.Hdoc, syntax.DashHdoc, syntax.WordHdoc:
		// a duplicated descriptor and a here-document name no file
	}
}

// reason records why the execution is not exact. The places where a needed variable stopped
// being fixed come first, because they come first in the text.
func (b *builder) reason(code ReasonCode, at Place, v arg) *Reason {
	for _, o := range v.origins {
		b.exec.Reasons = append(b.exec.Reasons, Reason{Code: o.code, Span: o.span, Text: o.text, At: AtCondition})
	}
	b.exec.Reasons = append(b.exec.Reasons, Reason{Code: code, Span: v.span, Text: v.raw, At: at})
	return &b.exec.Reasons[len(b.exec.Reasons)-1]
}

func (b *builder) operand(v arg) {
	if v.Kind == DynamicValue {
		index := len(b.exec.Operands)
		b.reason(DynamicWord, AtOperand, v).Index = &index
	}
	b.exec.Operands = append(b.exec.Operands, v.Value)
}

func (b *builder) option(name string, values ...Value) {
	use := b.exec.Options[name]
	use.Count++
	if use.Values == nil {
		use.Values = []Value{}
	}
	use.Values = append(use.Values, values...)
	b.exec.Options[name] = use
}

// command fills the program and the words of a command.
func (b *builder) command(args []arg) {
	if args[0].Kind != Literal {
		b.opaque = true
		b.reason(DynamicProgram, AtProgram, args[0])
		b.unspecified(args[1:])
		return
	}
	b.exec.Program = path.Base(args[0].Text)
	if spec, ok := b.a.specs.find(b.exec.Program); ok {
		b.specified(spec, args[1:])
		return
	}
	b.nospec = true
	b.reason(NoSpecReason, AtProgram, args[0])
	b.unspecified(args[1:])
}

// unspecified keeps the words of a command without a spec as written: a word that starts with a
// dash is an option under its own text, and nothing is claimed about values.
func (b *builder) unspecified(args []arg) {
	for _, v := range args {
		if v.Kind == Literal && len(v.Text) > 1 && strings.HasPrefix(v.Text, "-") {
			b.option(v.Text)
			continue
		}
		b.operand(v)
	}
}

func (b *builder) finish() Execution {
	switch {
	case b.opaque:
		b.exec.Certainty = Opaque
	case b.nospec:
		b.exec.Certainty = NoSpec
	case len(b.exec.Reasons) > 0:
		b.exec.Certainty = Dynamic
	default:
		b.exec.Certainty = Exact
	}
	return b.exec
}
