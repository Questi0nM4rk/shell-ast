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
	// attrs holds the variables declared with an attribute: integer, array, case, name reference.
	attrs map[string]bool
	// aliasAny: an alias was defined under a name the text does not fix.
	aliasAny bool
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
	// src and outer are the text the definition stands in and, for a nested script, the span
	// its executions are reported at.
	src   string
	outer *Span
}

func newState(vars map[string]string) state {
	s := state{vars: map[string]string{}, lost: map[string]origin{}, funcs: map[string]function{}, aliases: map[string]bool{}, attrs: map[string]bool{}}
	maps.Copy(s.vars, vars)
	_, s.ifs = vars["IFS"]
	return s
}

func (s state) clone() state {
	c := s
	c.vars, c.lost, c.funcs = maps.Clone(s.vars), maps.Clone(s.lost), maps.Clone(s.funcs)
	c.aliases, c.attrs = maps.Clone(s.aliases), maps.Clone(s.attrs)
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

// maybe walks statements that may or may not run. Whatever they change is not known afterwards.
func (a *analyzer) maybe(list []*syntax.Stmt, at origin) {
	before := a.st.clone()
	a.unsure++
	a.stmts(list)
	a.unsure--
	a.merge(before, at)
}

// merge makes the state that holds after a part of the text that may or may not have run. The
// part has been walked from the state before: every variable and function it left different is
// not known, with the place where that happened.
func (a *analyzer) merge(before state, at origin) {
	after := a.st
	for name := range before.vars {
		if value, ok := after.vars[name]; !ok || value != before.vars[name] {
			a.lost(name, at)
		}
	}
	for name := range after.vars {
		if _, ok := before.vars[name]; !ok {
			a.lost(name, at)
		}
	}
	mergeFunctions(before, after)
	for name := range before.aliases {
		after.aliases[name] = true
	}
	for name := range before.attrs {
		after.attrs[name] = true
	}
}

// mergeFunctions marks as unsure every function that one of two states has and the other has
// not, or has with another body.
func mergeFunctions(before, after state) {
	for name, fn := range before.funcs {
		if now, ok := after.funcs[name]; !ok || now != fn {
			fn.unsure = true
			after.funcs[name] = fn
		}
	}
	for name, fn := range after.funcs {
		if _, ok := before.funcs[name]; !ok {
			fn.unsure = true
			after.funcs[name] = fn
		}
	}
}

// lost makes a variable unknown and records where its value stopped being fixed.
func (a *analyzer) lost(name string, at origin) {
	if name == "IFS" {
		a.st.ifs = true
	}
	a.st.lose([]string{name}, at)
}

// maxProbes bounds the trial walks of loops inside loops.
const maxProbes = 3

// repeated walks a loop body whose number of runs the text does not fix. A run may start from
// what an earlier run left, so the body is walked once on trial to learn what it can change, and
// then for the report from a state in which all of that is unknown.
func (a *analyzer) repeated(body []*syntax.Stmt, at origin, more ...string) {
	before := a.st.clone()
	if a.probes >= maxProbes {
		a.sourced(nil)
	} else {
		reported, steps := len(a.out), a.steps
		a.probes++
		a.stmts(body)
		a.probes--
		a.out, a.steps = a.out[:reported], steps
		a.merge(before, at)
	}
	for _, name := range more {
		a.lost(name, at)
	}
	entry := a.st.clone()
	a.unsure++
	a.stmts(body)
	a.unsure--
	a.merge(entry, at)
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
		a.set(loop.Name.Value, item)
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
			// With lastpipe the last part runs in the shell of the text, and what it changes
			// there is not followed.
			a.sourced(nil)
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

// store sets a variable to the value of a plain assignment, when the text fixes that value. A
// variable with an attribute stores something else than what is written.
func (a *analyzer) store(name string, as *syntax.Assign) status {
	value := Value{Kind: Literal}
	if as.Value != nil {
		value = a.single(as.Value)
	}
	old, had := a.st.vars[name]
	switch {
	case value.Kind != Literal, a.st.attrs[name]:
		a.st.forget(name)
		return unknownStatus
	case as.Append && !had:
		a.st.forget(name)
	case as.Append:
		a.set(name, old+value.Text)
	default:
		a.set(name, value.Text)
	}
	return okStatus
}

// set gives a variable a value the text fixes.
func (a *analyzer) set(name, value string) {
	if name == "IFS" {
		a.st.ifs = true
	}
	a.st.set(name, value)
}

// assigns reports the substitutions of assignments and then applies them, in order.
func (a *analyzer) assigns(list []*syntax.Assign) status {
	for _, as := range list {
		a.assignSubsts(as)
	}
	return a.apply(list)
}

func (a *analyzer) assignSubsts(as *syntax.Assign) {
	a.wordSubsts(as.Value)
	if as.Array != nil {
		a.nodeSubsts(as.Array)
	}
	if as.Index != nil {
		a.nodeSubsts(as.Index)
	}
}

// apply records what assignments fix, each seeing the ones before it.
func (a *analyzer) apply(list []*syntax.Assign) status {
	result := okStatus
	for _, as := range list {
		if as.Index != nil {
			a.effects(as.Index)
		}
		if as.Array != nil {
			a.effects(as.Array)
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
