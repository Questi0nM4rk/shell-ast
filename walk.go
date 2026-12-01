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
	out   []Execution
	ctx   Context
	io    []*syntax.Redirect
	funcs map[string]*syntax.FuncDecl
	depth int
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

func (a *analyzer) stmts(list []*syntax.Stmt) {
	for _, s := range list {
		a.stmt(s)
	}
}

func (a *analyzer) stmt(s *syntax.Stmt) {
	saved, savedIO := a.ctx, a.io
	if s.Background {
		a.ctx.Background = true
	}
	a.io = append(a.io[:len(a.io):len(a.io)], s.Redirs...)
	a.cmd(s.Cmd)
	for _, r := range s.Redirs {
		a.wordSubsts(r.Word)
		a.wordSubsts(r.Hdoc)
	}
	a.ctx, a.io = saved, savedIO
}

func (a *analyzer) cmd(c syntax.Command) {
	switch c := c.(type) {
	case *syntax.CallExpr:
		a.call(c)
	case *syntax.BinaryCmd:
		a.binary(c)
	case *syntax.IfClause:
		a.ifClause(c)
	case *syntax.WhileClause:
		a.stmts(c.Cond)
		a.stmts(c.Do)
	case *syntax.ForClause:
		a.forClause(c)
	case *syntax.CaseClause:
		a.wordSubsts(c.Word)
		for _, item := range c.Items {
			a.stmts(item.Stmts)
		}
	default:
		a.otherCmd(c)
	}
}

func (a *analyzer) otherCmd(c syntax.Command) {
	switch c := c.(type) {
	case *syntax.Subshell:
		saved := a.ctx
		a.ctx.Subshell = true
		a.stmts(c.Stmts)
		a.ctx = saved
	case *syntax.Block:
		a.stmts(c.Stmts)
	case *syntax.FuncDecl:
		a.funcs[c.Name.Value] = c
	case *syntax.TimeClause:
		if c.Stmt != nil {
			a.stmt(c.Stmt)
		}
	case *syntax.CoprocClause:
		a.stmt(c.Stmt)
	case *syntax.DeclClause:
		a.assigns(c.Args)
	default:
		a.nodeSubsts(c)
	}
}

func (a *analyzer) binary(c *syntax.BinaryCmd) {
	saved := a.ctx
	if c.Op == syntax.Pipe || c.Op == syntax.PipeAll {
		a.ctx.Pipeline = true
	}
	a.stmt(c.X)
	a.stmt(c.Y)
	a.ctx = saved
}

func (a *analyzer) ifClause(c *syntax.IfClause) {
	for clause := c; clause != nil; clause = clause.Else {
		a.stmts(clause.Cond)
		a.stmts(clause.Then)
	}
}

func (a *analyzer) forClause(c *syntax.ForClause) {
	if loop, ok := c.Loop.(*syntax.WordIter); ok {
		for _, w := range loop.Items {
			a.wordSubsts(w)
		}
	} else {
		a.nodeSubsts(c.Loop)
	}
	a.stmts(c.Do)
}

func (a *analyzer) assigns(list []*syntax.Assign) {
	for _, as := range list {
		a.wordSubsts(as.Value)
		if as.Array != nil {
			a.nodeSubsts(as.Array)
		}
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
	a.stmts(list)
	a.ctx, a.io = saved, savedIO
}

// arg is one word of a command with its place in the text.
type arg struct {
	Value
	span Span
}

func (a *analyzer) span(n syntax.Node) Span {
	return Span{Start: int(n.Pos().Offset()), End: int(n.End().Offset())}
}

func (a *analyzer) raw(n syntax.Node) string {
	s := a.span(n)
	return a.src[s.Start:s.End]
}

func (a *analyzer) arg(w *syntax.Word) arg {
	return arg{Value: a.value(w), span: a.span(w)}
}

func (a *analyzer) call(c *syntax.CallExpr) {
	if len(c.Args) == 0 {
		a.assigns(c.Assigns)
		return
	}
	args := make([]arg, 0, len(c.Args))
	for _, w := range c.Args {
		args = append(args, a.arg(w))
	}
	if a.callFunction(args[0]) {
		a.callSubsts(c)
		return
	}
	b := newBuilder(a, c, args)
	for _, as := range c.Assigns {
		if as.Value != nil {
			b.exec.Env[as.Name.Value] = a.value(as.Value)
		} else {
			b.exec.Env[as.Name.Value] = Value{Kind: Literal}
		}
	}
	b.command(args)
	a.out = append(a.out, b.finish())
	a.callSubsts(c)
}

func (a *analyzer) callSubsts(c *syntax.CallExpr) {
	a.assigns(c.Assigns)
	for _, w := range c.Args {
		a.wordSubsts(w)
	}
}

// callFunction walks the body of a function defined earlier in the text when the command names it.
func (a *analyzer) callFunction(name arg) bool {
	decl, ok := a.funcs[name.Text]
	if !ok || name.Kind != Literal || a.depth >= maxFunctionDepth {
		return false
	}
	saved := a.ctx
	a.ctx.Function = true
	a.depth++
	a.stmt(decl.Body)
	a.depth--
	a.ctx = saved
	return true
}

// builder collects one execution.
type builder struct {
	a      *analyzer
	exec   Execution
	opaque bool
	nospec bool
}

func newBuilder(a *analyzer, c *syntax.CallExpr, args []arg) *builder {
	b := &builder{a: a, exec: Execution{
		Subcommand: []string{},
		Options:    map[string]OptionUse{},
		Operands:   []Value{},
		Argv:       make([]Value, 0, len(args)),
		Via:        []Via{},
		IO:         IO{Reads: []Value{}, Writes: []Value{}, Appends: []Value{}},
		Env:        map[string]Value{},
		Context:    a.ctx,
		Reasons:    []Reason{},
		Span:       Span{Start: args[0].span.Start, End: a.span(c).End},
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
	v := b.a.value(r.Word)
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

func (b *builder) reason(code ReasonCode, at Place, v arg) {
	b.exec.Reasons = append(b.exec.Reasons, Reason{Code: code, Span: v.span, Text: b.a.src[v.span.Start:v.span.End], At: at})
}

func (b *builder) operand(v arg) {
	if v.Kind == DynamicValue {
		index := len(b.exec.Operands)
		b.reason(DynamicWord, AtOperand, v)
		b.exec.Reasons[len(b.exec.Reasons)-1].Index = &index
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

// command fills the program and the words of a command that has no spec.
func (b *builder) command(args []arg) {
	if args[0].Kind != Literal {
		b.opaque = true
		b.reason(DynamicProgram, AtProgram, args[0])
	} else {
		b.exec.Program = path.Base(args[0].Text)
		b.nospec = true
		b.reason(NoSpecReason, AtProgram, args[0])
	}
	for _, v := range args[1:] {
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
