package shellast

import (
	"regexp"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

var identifier = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// forget makes variables unknown. A change to IFS also ends the default field splitting, and
// once a name reference exists a write may reach any variable.
func (a *analyzer) forget(names ...string) {
	if a.st.nameref && len(names) > 0 {
		a.sourced(nil)
		return
	}
	for _, name := range names {
		if name == "IFS" {
			a.st.ifs = true
		}
		a.st.forget(name)
	}
}

// operandNames are the words of a builtin that can name a variable: literal, not an option, with
// an index removed. The second result is false when a word is not fixed by the text, and then
// the builtin may write to any variable.
func operandNames(args []arg) ([]string, bool) {
	var names []string
	for _, v := range args[1:] {
		if v.Kind != Literal {
			return nil, false
		}
		name, _, _ := strings.Cut(v.Text, "[")
		if identifier.MatchString(name) {
			names = append(names, name)
		}
	}
	return names, true
}

// written makes the variables a builtin names unknown, or every variable when a name is not
// fixed by the text.
func (a *analyzer) written(args []arg, always ...string) {
	names, fixed := operandNames(args)
	if !fixed {
		a.sourced(nil)
		return
	}
	a.forget(names...)
	a.forget(always...)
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
		a.written(args, always...)
		return unknownStatus, false
	}
}

// printfInto is printf: it fills a variable only with -v, and its other words are data.
func (a *analyzer) printfInto(args []arg) (status, bool) {
	for i, v := range args {
		if v.Kind == Literal && v.Text == "-v" && i+1 < len(args) {
			a.written([]arg{args[0], args[i+1]})
		}
	}
	return unknownStatus, false
}

var builtinEffects = map[string]builtinEffect{
	"true": known(okStatus), ":": known(okStatus), "false": known(failStatus),
	"test": func(_ *analyzer, args []arg) (status, bool) { return evalTest(args), false },
	"[":    func(_ *analyzer, args []arg) (status, bool) { return evalTest(args), false },
	"read": writes("REPLY"), "getopts": writes("OPTARG", "OPTIND"),
	"mapfile": writes("MAPFILE"), "readarray": writes("MAPFILE"),
	"cd": writes("PWD", "OLDPWD"), "pushd": writes("PWD", "OLDPWD"), "popd": writes("PWD", "OLDPWD"),
	"printf": (*analyzer).printfInto, "wait": writes(), "let": writes(),
	"unset":  (*analyzer).unset,
	"source": (*analyzer).sourced, ".": (*analyzer).sourced,
	"set": (*analyzer).optionsChanged, "shopt": (*analyzer).optionsChanged,
	"alias": (*analyzer).alias, "unalias": (*analyzer).unalias,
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
	names, fixed := operandNames(args)
	if !fixed {
		// A name the text does not fix may be any variable or function.
		a.sourced(nil)
		for name, fn := range a.st.funcs {
			fn.unsure = true
			a.st.funcs[name] = fn
		}
		return unknownStatus, false
	}
	for _, name := range names {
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
// a text this package does not expand. A definition the text does not fix may be for any name.
func (a *analyzer) alias(args []arg) (status, bool) {
	for _, v := range args[1:] {
		name, _, defines := strings.Cut(v.Text, "=")
		switch {
		case v.Kind != Literal:
			a.st.aliasAny = true
		case defines:
			a.st.aliases[name] = true
		}
	}
	return unknownStatus, false
}

// unalias removes the aliases it names. One it does not name for certain stays.
func (a *analyzer) unalias(args []arg) (status, bool) {
	for _, v := range args[1:] {
		if v.Kind == Literal {
			delete(a.st.aliases, v.Text)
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

// controlsLoop reports whether a loop body may leave or restart the loop on its own, or leave
// the function or the shell. The number of runs of such a loop is not the length of its list.
// A command whose name is not a plain word may be any of these, and so may a script.
func controlsLoop(body []*syntax.Stmt) bool {
	found := false
	for _, s := range body {
		syntax.Walk(s, func(n syntax.Node) bool {
			if call, ok := n.(*syntax.CallExpr); ok {
				found = found || mayControl(call)
			}
			return !found
		})
	}
	return found
}

var loopControl = map[string]bool{
	"break": true, "continue": true, "return": true, "exit": true, "eval": true, "source": true, ".": true,
}

func mayControl(call *syntax.CallExpr) bool {
	for i, w := range call.Args {
		text, plain := plainText(w)
		if (i == 0 && !plain) || loopControl[text] {
			return true
		}
	}
	return false
}

// plainText is the text of a word made only of literal and quoted literal parts.
func plainText(w *syntax.Word) (string, bool) {
	var text strings.Builder
	for _, part := range w.Parts {
		switch p := part.(type) {
		case *syntax.Lit:
			text.WriteString(p.Value)
		case *syntax.SglQuoted:
			text.WriteString(p.Value)
		case *syntax.DblQuoted:
			inner, ok := plainText(&syntax.Word{Parts: p.Parts})
			if !ok {
				return "", false
			}
			text.WriteString(inner)
		default:
			return "", false
		}
	}
	return text.String(), true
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

var integer = regexp.MustCompile(`^-?[0-9]+$`)

// effects applies what expanding a word does to the state: ${X:=v} assigns, and so can
// arithmetic. Arithmetic also evaluates the value of a variable as an expression, so a variable
// in it whose value is not a plain number may make it write anywhere.
func (a *analyzer) effects(node syntax.Node) {
	if node == nil {
		// A statement can be a redirect alone, with no command.
		return
	}
	syntax.Walk(node, func(n syntax.Node) bool {
		p, ok := n.(*syntax.ParamExp)
		if ok && p.Param != nil && p.Exp != nil && (p.Exp.Op == syntax.AssignUnset || p.Exp.Op == syntax.AssignUnsetOrNull) {
			a.forget(p.Param.Value)
		}
		return true
	})
	for _, name := range arithmeticNames(node) {
		if value, known := a.st.vars[name]; known && !integer.MatchString(value) {
			a.sourced(nil)
			return
		}
		a.forget(name)
	}
}
