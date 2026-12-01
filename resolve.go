package shellast

import (
	"maps"

	"mvdan.cc/sh/v3/syntax"
)

// maxSteps is the number of executions one call reports before it stops following loops.
const maxSteps = 10000

// status is the exit status of a statement when the text fixes it.
type status struct {
	known bool
	ok    bool
}

var (
	unknownStatus = status{}
	okStatus      = status{known: true, ok: true}
	failStatus    = status{known: true}
)

// origin is the place where the value of a variable stopped being fixed by the text.
type origin struct {
	code ReasonCode
	span Span
	text string
}

// state is what the text has fixed so far: the variables whose values are known, and for a
// variable that was known and no longer is, where that ended.
type state struct {
	vars map[string]string
	lost map[string]origin
}

func newState(vars map[string]string) state {
	s := state{vars: map[string]string{}, lost: map[string]origin{}}
	maps.Copy(s.vars, vars)
	return s
}

func (s state) clone() state {
	return state{vars: maps.Clone(s.vars), lost: maps.Clone(s.lost)}
}

func (s state) set(name, value string) {
	s.vars[name] = value
	delete(s.lost, name)
}

func (s state) forget(name string) {
	delete(s.vars, name)
	delete(s.lost, name)
}

func (s state) lose(names []string, at origin) {
	for _, name := range names {
		delete(s.vars, name)
		s.lost[name] = at
	}
}

func (s state) forgetAll() {
	clear(s.vars)
	clear(s.lost)
}

// assigned lists the variables a part of the text may give a value to.
func assigned(nodes ...syntax.Node) []string {
	var names []string
	for _, node := range nodes {
		syntax.Walk(node, func(n syntax.Node) bool {
			switch n := n.(type) {
			case *syntax.Assign:
				if n.Name != nil {
					names = append(names, n.Name.Value)
				}
			case *syntax.WordIter:
				names = append(names, n.Name.Value)
			case *syntax.CallExpr:
				names = append(names, readNames(n)...)
			}
			return true
		})
	}
	return names
}

// readNames lists the variables the builtin read fills.
func readNames(c *syntax.CallExpr) []string {
	if len(c.Args) == 0 || c.Args[0].Lit() != "read" {
		return nil
	}
	var names []string
	for _, w := range c.Args[1:] {
		if name := w.Lit(); name != "" && name[0] != '-' {
			names = append(names, name)
		}
	}
	return names
}

func stmtNodes(list []*syntax.Stmt) []syntax.Node {
	nodes := make([]syntax.Node, 0, len(list))
	for _, s := range list {
		nodes = append(nodes, s)
	}
	return nodes
}

// maybe walks statements that may or may not run. What they assign is not known afterwards.
func (a *analyzer) maybe(list []*syntax.Stmt, at origin) {
	a.stmts(list)
	a.st.lose(assigned(stmtNodes(list)...), at)
}

// repeated walks a loop body whose number of runs the text does not fix.
func (a *analyzer) repeated(body []*syntax.Stmt, at origin, more ...string) {
	names := append(assigned(stmtNodes(body)...), more...)
	a.st.lose(names, at)
	a.stmts(body)
	a.st.lose(names, at)
}

// originOf is the place of a node, as the reason of a later execution will name it.
func (a *analyzer) originOf(code ReasonCode, node syntax.Node) origin {
	return a.originBetween(code, node.Pos(), node.End())
}

func (a *analyzer) originBetween(code ReasonCode, from, to syntax.Pos) origin {
	return origin{code: code, span: a.report(from, to), text: a.src[from.Offset():to.Offset()]}
}

func (a *analyzer) listOrigin(list []*syntax.Stmt) origin {
	if len(list) == 0 {
		return origin{code: StateUnknown}
	}
	return a.originBetween(StateUnknown, list[0].Pos(), a.stmtEnd(list[len(list)-1]))
}

func (a *analyzer) ifClause(c *syntax.IfClause) status {
	for clause := c; clause != nil; clause = clause.Else {
		if clause.ThenPos.IsValid() {
			cond := a.stmts(clause.Cond)
			if !cond.known {
				a.unknownIf(clause)
				return unknownStatus
			}
			if !cond.ok {
				continue
			}
		}
		return a.stmts(clause.Then)
	}
	return okStatus
}

// unknownIf walks every branch from a condition the text does not fix.
func (a *analyzer) unknownIf(c *syntax.IfClause) {
	at := a.listOrigin(c.Cond)
	a.maybe(c.Then, at)
	for clause := c.Else; clause != nil; clause = clause.Else {
		a.maybe(clause.Cond, at)
		a.maybe(clause.Then, at)
	}
}

func (a *analyzer) whileClause(c *syntax.WhileClause) status {
	cond := a.stmts(c.Cond)
	if cond.known && cond.ok == c.Until {
		return okStatus
	}
	a.repeated(c.Do, a.listOrigin(c.Cond))
	return unknownStatus
}

func (a *analyzer) forClause(c *syntax.ForClause) status {
	loop, ok := c.Loop.(*syntax.WordIter)
	if !ok {
		a.nodeSubsts(c.Loop)
		a.repeated(c.Do, a.originOf(StateUnknown, c.Loop))
		return unknownStatus
	}
	items, fixed := a.items(loop)
	if !fixed {
		a.repeated(c.Do, a.originOf(StateUnknown, loop), loop.Name.Value)
		return unknownStatus
	}
	for _, item := range items {
		if a.steps >= maxSteps {
			a.repeated(c.Do, a.originOf(StepLimit, loop), loop.Name.Value)
			return unknownStatus
		}
		a.st.set(loop.Name.Value, item)
		a.stmts(c.Do)
	}
	return unknownStatus
}

// items are the values a for loop runs over, when the text fixes all of them.
func (a *analyzer) items(loop *syntax.WordIter) ([]string, bool) {
	var items []string
	for _, w := range loop.Items {
		a.wordSubsts(w)
		for _, v := range a.fields(w) {
			if v.Kind != Literal {
				return nil, false
			}
			items = append(items, v.Text)
		}
	}
	return items, true
}

func (a *analyzer) binary(c *syntax.BinaryCmd) status {
	if c.Op == syntax.Pipe || c.Op == syntax.PipeAll {
		saved := a.ctx
		a.ctx.Pipeline = true
		a.isolated(func() { a.stmt(c.X) })
		var last status
		a.isolated(func() { last = a.stmt(c.Y) })
		a.ctx = saved
		return last
	}
	left := a.stmt(c.X)
	if !left.known {
		a.maybe([]*syntax.Stmt{c.Y}, a.originBetween(StateUnknown, c.X.Pos(), a.stmtEnd(c.X)))
		return unknownStatus
	}
	if left.ok == (c.Op == syntax.AndStmt) {
		return a.stmt(c.Y)
	}
	return left
}

// isolated runs a part of the text whose assignments do not reach the rest: a subshell, a part
// of a pipeline, a substitution, a background command.
func (a *analyzer) isolated(run func()) {
	saved := a.st.clone()
	run()
	a.st = saved
}

// assign records what an assignment fixes.
func (a *analyzer) assign(as *syntax.Assign) status {
	if as.Name == nil {
		return unknownStatus
	}
	name := as.Name.Value
	if as.Naked {
		return okStatus
	}
	if as.Array != nil || as.Index != nil {
		a.st.forget(name)
		return okStatus
	}
	value := Value{Kind: Literal}
	if as.Value != nil {
		value = a.single(as.Value)
	}
	old, had := a.st.vars[name]
	switch {
	case value.Kind != Literal, as.Append && !had:
		a.st.forget(name)
	case as.Append:
		a.st.set(name, old+value.Text)
	default:
		a.st.set(name, value.Text)
	}
	if value.Kind != Literal {
		return unknownStatus
	}
	return okStatus
}

func (a *analyzer) assigns(list []*syntax.Assign) status {
	result := okStatus
	for _, as := range list {
		a.wordSubsts(as.Value)
		if as.Array != nil {
			a.nodeSubsts(as.Array)
		}
		if st := a.assign(as); !st.known {
			result = unknownStatus
		}
	}
	return result
}

// builtin applies what a shell builtin does to the state, and gives its status when the text
// fixes it. The second result says that the builtin is one that changes nothing outside the
// shell and is not reported as an execution.
func (a *analyzer) builtin(args []arg) (status, bool) {
	if args[0].Kind != Literal {
		return unknownStatus, false
	}
	switch args[0].Text {
	case "true", ":":
		return okStatus, true
	case "false":
		return failStatus, true
	case "test", "[":
		return evalTest(args), false
	case "read", "unset":
		for _, v := range args[1:] {
			a.st.forget(v.Text)
		}
	case "source", ".":
		a.st.forgetAll()
	}
	return unknownStatus, false
}

// evalTest gives the status of test or [ for the few forms the text can fix: one string, a
// string with -z or -n, and two strings with =, == or !=.
func evalTest(args []arg) status {
	words := make([]string, 0, len(args))
	for _, v := range args[1:] {
		if v.Kind != Literal {
			return unknownStatus
		}
		words = append(words, v.Text)
	}
	if args[0].Text == "[" {
		if len(words) == 0 || words[len(words)-1] != "]" {
			return unknownStatus
		}
		words = words[:len(words)-1]
	}
	return testWords(words)
}

func truth(b bool) status { return status{known: true, ok: b} }

func testWords(words []string) status {
	switch len(words) {
	case 1:
		return truth(words[0] != "")
	case 2:
		return testUnary(words[0], words[1])
	case 3:
		return testBinary(words[0], words[1], words[2])
	}
	return unknownStatus
}

func testUnary(op, s string) status {
	switch op {
	case "-z":
		return truth(s == "")
	case "-n":
		return truth(s != "")
	}
	return unknownStatus
}

func testBinary(left, op, right string) status {
	switch op {
	case "=", "==":
		return truth(left == right)
	case "!=":
		return truth(left != right)
	}
	return unknownStatus
}

// stmtEnd is the end of a statement without the separator that ends it.
func (a *analyzer) stmtEnd(s *syntax.Stmt) syntax.Pos {
	if s.Cmd == nil {
		return s.End()
	}
	return s.Cmd.End()
}
