package shellast

import (
	"regexp"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

var identifier = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// forget makes a variable unknown. A change to IFS also ends the default field splitting.
func (a *analyzer) forget(names ...string) {
	for _, name := range names {
		if name == "IFS" {
			a.st.ifs = true
		}
		a.st.forget(name)
	}
}

// operandNames are the words of a builtin that can name a variable: literal and not an option.
func operandNames(args []arg) []string {
	var names []string
	for _, v := range args[1:] {
		if v.Kind == Literal && identifier.MatchString(v.Text) {
			names = append(names, v.Text)
		}
	}
	return names
}

// builtinEffect is what a shell builtin does to the state. It gives the status when the text
// fixes it, and says whether the builtin is one that is not reported as an execution.
type builtinEffect func(a *analyzer, args []arg) (st status, silent bool)

func known(st status) builtinEffect {
	return func(*analyzer, []arg) (status, bool) { return st, true }
}

// writes is a builtin that fills the variables it names, and some it always fills.
func writes(always ...string) builtinEffect {
	return func(a *analyzer, args []arg) (status, bool) {
		a.forget(operandNames(args)...)
		a.forget(always...)
		return unknownStatus, false
	}
}

var builtinEffects = map[string]builtinEffect{
	"true": known(okStatus), ":": known(okStatus), "false": known(failStatus),
	"test": func(_ *analyzer, args []arg) (status, bool) { return evalTest(args), false },
	"[":    func(_ *analyzer, args []arg) (status, bool) { return evalTest(args), false },
	"read": writes("REPLY"), "getopts": writes("OPTARG", "OPTIND"),
	"mapfile": writes("MAPFILE"), "readarray": writes("MAPFILE"),
	"cd": writes("PWD", "OLDPWD"), "pushd": writes("PWD", "OLDPWD"), "popd": writes("PWD", "OLDPWD"),
	"printf": writes(), "wait": writes(), "let": writes(),
	"unset":  (*analyzer).unset,
	"source": (*analyzer).sourced, ".": (*analyzer).sourced,
	"set": (*analyzer).optionsChanged, "shopt": (*analyzer).optionsChanged,
	"alias": (*analyzer).alias,
}

// builtin applies what a shell builtin does to the state.
func (a *analyzer) builtin(args []arg) (status, bool) {
	if args[0].Kind != Literal {
		return unknownStatus, false
	}
	if effect, ok := builtinEffects[args[0].Text]; ok {
		return effect(a, args)
	}
	return unknownStatus, false
}

// unset removes variables, and functions: with -f only functions, and without it a function of
// the name when no variable has it, which the text does not always fix.
func (a *analyzer) unset(args []arg) (status, bool) {
	onlyFunctions := false
	for _, v := range args[1:] {
		if v.Kind == Literal && v.Text == "-f" {
			onlyFunctions = true
		}
	}
	for _, name := range operandNames(args) {
		fn, defined := a.st.funcs[name]
		switch {
		case onlyFunctions:
			delete(a.st.funcs, name)
		case defined:
			fn.unsure = true
			a.st.funcs[name] = fn
			a.forget(name)
		default:
			a.forget(name)
		}
	}
	return unknownStatus, false
}

// sourced is a file read into the shell of the text: nothing is known afterwards.
func (a *analyzer) sourced([]arg) (status, bool) {
	a.st.forgetAll()
	a.st.ifs, a.st.options = true, true
	return unknownStatus, false
}

// optionsChanged records that set or shopt ran. A pipeline may then fail on any part, and its
// last part may run in the shell of the text.
func (a *analyzer) optionsChanged([]arg) (status, bool) {
	a.st.options = true
	return unknownStatus, false
}

// alias records the names an alias was defined for. A later command of that name is replaced by
// a text this package does not expand.
func (a *analyzer) alias(args []arg) (status, bool) {
	for _, v := range args[1:] {
		if name, _, ok := strings.Cut(v.Text, "="); ok && v.Kind == Literal {
			a.st.aliases[name] = true
		}
	}
	return unknownStatus, false
}

// specialBuiltins are the POSIX special builtins: an assignment before one stays in the shell.
var specialBuiltins = map[string]bool{
	":": true, ".": true, "break": true, "continue": true, "eval": true, "exec": true, "exit": true,
	"export": true, "readonly": true, "return": true, "set": true, "shift": true, "times": true,
	"trap": true, "unset": true,
}

// declared lists the functions a part of the text defines.
func declared(nodes ...syntax.Node) []*syntax.FuncDecl {
	var out []*syntax.FuncDecl
	for _, node := range nodes {
		syntax.Walk(node, func(n syntax.Node) bool {
			if decl, ok := n.(*syntax.FuncDecl); ok && decl.Name != nil && decl.Body != nil {
				out = append(out, decl)
			}
			return true
		})
	}
	return out
}

// locals lists the variables a function body declares for itself.
func locals(body syntax.Node) []string {
	var names []string
	syntax.Walk(body, func(n syntax.Node) bool {
		decl, ok := n.(*syntax.DeclClause)
		if !ok || (decl.Variant.Value != "local" && decl.Variant.Value != "declare" && decl.Variant.Value != "typeset") {
			return true
		}
		for _, as := range decl.Args {
			if as.Name != nil {
				names = append(names, as.Name.Value)
			}
		}
		return true
	})
	return names
}

// controlsLoop reports whether a loop body leaves or restarts the loop on its own, or leaves the
// function or the shell. The number of runs of such a loop is not the length of its list.
func controlsLoop(body []*syntax.Stmt) bool {
	found := false
	for _, s := range body {
		syntax.Walk(s, func(n syntax.Node) bool {
			if call, ok := n.(*syntax.CallExpr); ok && len(call.Args) > 0 {
				switch call.Args[0].Lit() {
				case "break", "continue", "return", "exit":
					found = true
				}
			}
			return !found
		})
	}
	return found
}

// arithmeticNames lists what looks like a variable inside the arithmetic of a node. Arithmetic
// can assign, so each of them stops being known.
func arithmeticNames(node syntax.Node) []string {
	var names []string
	collect := func(n syntax.Node) {
		syntax.Walk(n, func(inner syntax.Node) bool {
			if lit, ok := inner.(*syntax.Lit); ok && identifier.MatchString(lit.Value) {
				names = append(names, lit.Value)
			}
			return true
		})
	}
	syntax.Walk(node, func(n syntax.Node) bool {
		switch n := n.(type) {
		case *syntax.ArithmExp:
			collect(n.X)
			return false
		case *syntax.ArithmCmd:
			collect(n.X)
			return false
		case *syntax.LetClause, *syntax.CStyleLoop:
			collect(n)
			return false
		}
		return true
	})
	return names
}

// effects applies what expanding a word does to the state: ${X:=v} assigns, and so can
// arithmetic.
func (a *analyzer) effects(node syntax.Node) {
	if node == nil {
		return
	}
	syntax.Walk(node, func(n syntax.Node) bool {
		p, ok := n.(*syntax.ParamExp)
		if ok && p.Param != nil && p.Exp != nil && (p.Exp.Op == syntax.AssignUnset || p.Exp.Op == syntax.AssignUnsetOrNull) {
			a.forget(p.Param.Value)
		}
		return true
	})
	a.forget(arithmeticNames(node)...)
}
