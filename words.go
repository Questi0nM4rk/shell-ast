package shellast

import (
	"mvdan.cc/sh/v3/expand"
	"mvdan.cc/sh/v3/syntax"
)

// value is the word as the program receives it when the text fixes it, and the word as written
// when it does not.
func (a *analyzer) value(w *syntax.Word) Value {
	if fixed(w.Parts) {
		text, err := expand.Literal(&expand.Config{Env: expand.ListEnviron()}, w)
		if err == nil {
			return Value{Kind: Literal, Text: text}
		}
	}
	return Value{Kind: DynamicValue, Text: a.raw(w)}
}

// fixed reports whether the parts of a word hold no expansion: nothing a variable, a command,
// the files of a directory or the user's home could change.
func fixed(parts []syntax.WordPart) bool {
	for i, part := range parts {
		switch p := part.(type) {
		case *syntax.Lit:
			if hasGlob(p.Value) || (i == 0 && len(p.Value) > 0 && p.Value[0] == '~') {
				return false
			}
		case *syntax.SglQuoted:
		case *syntax.DblQuoted:
			if !quotedFixed(p.Parts) {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func quotedFixed(parts []syntax.WordPart) bool {
	for _, part := range parts {
		if _, ok := part.(*syntax.Lit); !ok {
			return false
		}
	}
	return true
}

// hasGlob reports whether an unquoted literal holds a pattern character that is not escaped.
func hasGlob(s string) bool {
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
		case '*', '?', '[':
			return true
		}
	}
	return false
}
