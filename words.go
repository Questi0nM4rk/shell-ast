package shellast

import (
	"slices"
	"strings"

	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/syntax"
)

// config is the expansion setup of a call: the variables the text has fixed and nothing else.
func (a *analyzer) config() *expand.Config {
	pairs := make([]string, 0, len(a.st.vars))
	for name, value := range a.st.vars {
		pairs = append(pairs, name+"="+value)
	}
	return &expand.Config{Env: expand.ListEnviron(pairs...), NoUnset: true}
}

func (a *analyzer) dynamic(w *syntax.Word) Value {
	return Value{Kind: DynamicValue, Text: a.raw(w)}
}

// fields are the words a program receives for one word of the text: none, one or several when
// the text fixes them, and the word as written when it does not.
func (a *analyzer) fields(w *syntax.Word) []Value {
	if !a.fixed(w) || (a.st.ifs && unquotedParam(w.Parts)) {
		// With an IFS that is not the default, how a value is split is not modelled.
		return []Value{a.dynamic(w)}
	}
	texts, err := expand.Fields(a.config(), w)
	if err != nil {
		return []Value{a.dynamic(w)}
	}
	if unquotedParam(w.Parts) && slices.ContainsFunc(texts, hasGlob) {
		return []Value{a.dynamic(w)}
	}
	out := make([]Value, 0, len(texts))
	for _, text := range texts {
		out = append(out, Value{Kind: Literal, Text: text})
	}
	return out
}

// single is a word that the shell does not split: the value of an assignment, the target of a
// redirect.
func (a *analyzer) single(w *syntax.Word) Value {
	defer a.effects(w)
	if a.fixed(w) && !laterTilde(w.Parts) && !escaped(w.Parts) {
		if text, err := expand.Literal(a.config(), w); err == nil {
			return Value{Kind: Literal, Text: text}
		}
	}
	return a.dynamic(w)
}

// origins are the places where a variable the word needs stopped being fixed by the text.
func (a *analyzer) origins(w *syntax.Word) []origin {
	var out []origin
	syntax.Walk(w, func(n syntax.Node) bool {
		if p, ok := n.(*syntax.ParamExp); ok && p.Param != nil {
			if o, lost := a.st.lost[p.Param.Value]; lost && !slices.Contains(out, o) {
				out = append(out, o)
			}
		}
		return true
	})
	return out
}

// fixed reports whether the text fixes a word: it holds nothing that a command, the files of a
// directory or a variable without a known value could change.
func (a *analyzer) fixed(w *syntax.Word) bool {
	return a.litsFixed(w.Parts) && a.expansionsFixed(w) && !a.braceTilde(w)
}

// braceTilde reports a word in which brace expansion could uncover a tilde. Brace expansion
// comes first, also across quoted parts, and a tilde it uncovers names a user.
func (a *analyzer) braceTilde(w *syntax.Word) bool {
	hasBrace := slices.ContainsFunc(w.Parts, func(part syntax.WordPart) bool {
		lit, ok := part.(*syntax.Lit)
		return ok && strings.Contains(lit.Value, "{")
	})
	return hasBrace && strings.Contains(a.raw(w), "~")
}

func (a *analyzer) litsFixed(parts []syntax.WordPart) bool {
	for i, part := range parts {
		if lit, ok := part.(*syntax.Lit); ok && !a.litFixed(lit.Value, i == 0) {
			return false
		}
	}
	return true
}

// litFixed reports whether an unquoted piece of a word is the same on every machine.
func (a *analyzer) litFixed(text string, first bool) bool {
	switch {
	case hasGlob(text):
		return false
	case (a.posix || a.st.options) && strings.ContainsAny(text, "{}"):
		// POSIX has no brace expansion, and after set or shopt it may be off.
		return false
	case strings.Contains(text, "~") && strings.Contains(text, "{"):
		// Brace expansion comes first, and a tilde it uncovers names a user.
		return false
	case first && strings.HasPrefix(text, "~"):
		return a.homeTilde(text)
	}
	return true
}

// homeTilde reports whether a leading tilde stands for a home directory the call was given.
func (a *analyzer) homeTilde(lit string) bool {
	_, known := a.st.vars["HOME"]
	return known && (lit == "~" || strings.HasPrefix(lit, "~/"))
}

func (a *analyzer) expansionsFixed(w *syntax.Word) bool {
	ok := true
	syntax.Walk(w, func(n syntax.Node) bool {
		switch n := n.(type) {
		case *syntax.ParamExp:
			ok = ok && a.paramFixed(n)
		case *syntax.CmdSubst, *syntax.ArithmExp, *syntax.ProcSubst, *syntax.ExtGlob:
			ok = false
		}
		return ok
	})
	return ok
}

func (a *analyzer) paramFixed(p *syntax.ParamExp) bool {
	if p.Param == nil || !plain(p) || nestedTilde(p) || nestedQuote(p) {
		return false
	}
	value, known := a.st.vars[p.Param.Value]
	// The length of a value, a slice of it and a pattern on it count characters, and what a
	// character is depends on a locale the text does not hold.
	if operated(p) && a.st.options {
		// After set or shopt, an option may change what the operation gives.
		return false
	}
	return known && (!operated(p) || ascii(value))
}

// plain reports an expansion of one named variable: not indirect, not a list of names, not an
// element of an array.
func plain(p *syntax.ParamExp) bool {
	return !p.Excl && p.Names == 0 && p.Index == nil
}

// operated reports an expansion that does more than give the value.
func operated(p *syntax.ParamExp) bool {
	return p.Length || p.Width || p.Exp != nil || p.Slice != nil || p.Repl != nil
}

// nestedQuote reports a quoted or escaped part in a word inside an expansion, such as the
// default of ${X:-'a b'} or ${X:-a\ b}, or the pattern of ${X#"a*"}. Whether such a part is
// split or matched as a pattern follows rules this package does not model.
func nestedQuote(p *syntax.ParamExp) bool {
	found := false
	syntax.Walk(p, func(n syntax.Node) bool {
		switch n := n.(type) {
		case *syntax.SglQuoted, *syntax.DblQuoted:
			found = true
		case *syntax.Lit:
			found = found || strings.Contains(n.Value, "\\")
		}
		return !found
	})
	return found
}

func ascii(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

// escaped reports a backslash in an unquoted part of a word that is not split, such as the
// value of an assignment.
func escaped(parts []syntax.WordPart) bool {
	return slices.ContainsFunc(parts, func(part syntax.WordPart) bool {
		lit, ok := part.(*syntax.Lit)
		return ok && strings.Contains(lit.Value, "\\")
	})
}

// laterTilde reports a tilde that is not the first character of a word. In the value of an
// assignment the shell expands one after a colon too, and which user it names is not in the text.
func laterTilde(parts []syntax.WordPart) bool {
	for i, part := range parts {
		lit, ok := part.(*syntax.Lit)
		if !ok {
			continue
		}
		rest := lit.Value
		if i == 0 && strings.HasPrefix(rest, "~") {
			rest = rest[1:]
		}
		if strings.Contains(rest, "~") {
			return true
		}
	}
	return false
}

// nestedTilde reports a tilde in a word inside an expansion, such as the default of ${X:-~user}.
// The shell expands it there, and a user's home directory is not in the text.
func nestedTilde(p *syntax.ParamExp) bool {
	found := false
	syntax.Walk(p, func(n syntax.Node) bool {
		if lit, ok := n.(*syntax.Lit); ok && lit != p.Param && strings.Contains(lit.Value, "~") {
			found = true
		}
		return !found
	})
	return found
}

func unquotedParam(parts []syntax.WordPart) bool {
	return slices.ContainsFunc(parts, func(part syntax.WordPart) bool {
		_, ok := part.(*syntax.ParamExp)
		return ok
	})
}

// hasGlob reports whether a text holds a pattern that is not escaped: a star, a question mark,
// or a bracket that is closed later.
func hasGlob(s string) bool {
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
		case '*', '?':
			return true
		case '[':
			if strings.IndexByte(s[i+1:], ']') >= 0 {
				return true
			}
		}
	}
	return false
}
