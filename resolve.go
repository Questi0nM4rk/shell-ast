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
	vars    map[string]string
	lost    map[string]origin
	funcs   map[string]function
	aliases map[string]bool
	// ifs: IFS was assigned or may have been, so the default field splitting does not hold.
	ifs bool
	// options: set or shopt ran, so a pipeline may fail on any part and its last part may run
	// in the shell of the text.
	options bool
	// nameref: a name reference exists, so an assignment may reach another variable.
	nameref bool
}

// function is a function the text defines. It is unsure when the definition may not have run.
type function struct {
	decl   *syntax.FuncDecl
	unsure bool
}

func newState(vars map[string]string) state {
	s := state{vars: map[string]string{}, lost: map[string]origin{}, funcs: map[string]function{}, aliases: map[string]bool{}}
	maps.Copy(s.vars, vars)
	_, s.ifs = vars["IFS"]
	return s
}

func (s state) clone() state {
	c := s
	c.vars, c.lost, c.funcs, c.aliases = maps.Clone(s.vars), maps.Clone(s.lost), maps.Clone(s.funcs), maps.Clone(s.aliases)
	return c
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

// restore gives a variable back the value it had in an earlier state.
func (s state) restore(name string, from state) {
	s.forget(name)
	if value, ok := from.vars[name]; ok {
		s.vars[name] = value
	}
	if at, ok := from.lost[name]; ok {
		s.lost[name] = at
	}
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
	a.uncertain(stmtNodes(list), at)
}

// uncertain records that a part of the text may or may not have run: what it assigns is not
// known, and a function it defines may or may not be the one a later command names.
func (a *analyzer) uncertain(nodes []syntax.Node, at origin, more ...string) {
	names := append(assigned(nodes...), more...)
	for _, name := range names {
		if name == "IFS" {
			a.st.ifs = true
		}
	}
	a.st.lose(names, at)
	for _, decl := range declared(nodes...) {
		a.st.funcs[decl.Name.Value] = function{decl: decl, unsure: true}
	}
}

// repeated walks a loop body whose number of runs the text does not fix.
func (a *analyzer) repeated(body []*syntax.Stmt, at origin, more ...string) {
	a.uncertain(stmtNodes(body), at, more...)
	a.stmts(body)
	a.uncertain(stmtNodes(body), at, more...)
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
		a.repeated(c.Do, a.originOf(StateUnknown, c.Loop), arithmeticNames(c.Loop)...)
		return unknownStatus
	}
	items, fixed := a.items(loop)
	// Without "in", the loop runs over the positional parameters, which the text does not hold.
	// A body that leaves the loop on its own does not run once per item.
	if !fixed || !loop.InPos.IsValid() || controlsLoop(c.Do) {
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
	fixed := true
	for _, w := range loop.Items {
		a.wordSubsts(w)
		for _, v := range a.fields(w) {
			fixed = fixed && v.Kind == Literal
			items = append(items, v.Text)
		}
		a.effects(w)
	}
	return items, fixed
}

func (a *analyzer) binary(c *syntax.BinaryCmd) status {
	if c.Op == syntax.Pipe || c.Op == syntax.PipeAll {
		saved := a.ctx
		a.ctx.Pipeline = true
		a.isolated(func() { a.stmt(c.X) })
		var last status
		a.isolated(func() { last = a.stmt(c.Y) })
		a.ctx = saved
		if a.st.options {
			a.uncertain([]syntax.Node{c.Y}, a.originOf(StateUnknown, c))
			return unknownStatus
		}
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
	if name == "IFS" {
		a.st.ifs = true
	}
	switch {
	case a.st.nameref:
		a.st.forgetAll()
		return unknownStatus
	case as.Array != nil, as.Index != nil:
		a.st.forget(name)
		return okStatus
	}
	return a.store(name, as)
}

// store sets a variable to the value of a plain assignment, when the text fixes that value.
func (a *analyzer) store(name string, as *syntax.Assign) status {
	value := Value{Kind: Literal}
	if as.Value != nil {
		value = a.single(as.Value)
	}
	old, had := a.st.vars[name]
	switch {
	case value.Kind != Literal:
		a.st.forget(name)
		return unknownStatus
	case as.Append && !had:
		a.st.forget(name)
	case as.Append:
		a.st.set(name, old+value.Text)
	default:
		a.st.set(name, value.Text)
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
		if as.Index != nil {
			a.nodeSubsts(as.Index)
		}
		if st := a.assign(as); !st.known {
			result = unknownStatus
		}
	}
	return result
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
