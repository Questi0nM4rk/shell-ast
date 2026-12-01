package shellast

import (
	"regexp"
	"strings"
)

// envName is the only expansion env accepts in a -S string: ${NAME}.
var envName = regexp.MustCompile(`^\{([A-Za-z_][A-Za-z0-9_]*)\}`)

// envSplitter splits the string of `env -S` the way GNU env does. env splits it itself and runs
// no shell: white space is a space, tab, newline, vertical tab, form feed or carriage return;
// single quotes are literal but for \\ and \'; a backslash escape, \_ and \c have meanings of
// their own; # at the start of a word begins a comment.
type envSplitter struct {
	words   []Value
	text    strings.Builder
	open    bool // a word is being read
	dynamic bool // the word holds ${NAME}
	quote   byte // 0, ' or "
	stop    bool // \c was read: the rest of the string is dropped
	bad     bool // env refuses the string
}

func (s *envSplitter) end() {
	if !s.open {
		return
	}
	kind := Literal
	if s.dynamic {
		kind = DynamicValue
	}
	s.words = append(s.words, Value{Kind: kind, Text: s.text.String()})
	s.text.Reset()
	s.open, s.dynamic = false, false
}

// splitEnv returns the words env hands to the command for a -S string. The second result is
// false when env refuses the string.
func splitEnv(str string) ([]Value, bool) {
	s := &envSplitter{words: []Value{}}
	for i := 0; i < len(str) && !s.stop && !s.bad; i++ {
		i += s.step(str, i)
	}
	if s.bad || s.quote != 0 {
		return nil, false
	}
	s.end()
	return s.words, true
}

// step reads the character at i and returns how many more characters it consumed.
func (s *envSplitter) step(str string, i int) int {
	ch := str[i]
	switch {
	case s.quote == '\'':
		return s.single(str, i)
	case s.quote == 0 && strings.IndexByte(" \t\n\v\f\r", ch) >= 0:
		s.end()
		return 0
	case s.quote == 0 && ch == '#' && !s.open:
		s.stop = true
		return 0
	}
	opens := !s.open
	s.open = true
	return s.char(str, i, opens)
}

// char reads a character that belongs to a word.
func (s *envSplitter) char(str string, i int, opens bool) int {
	ch := str[i]
	switch ch {
	case '"':
		s.quote ^= '"'
	case '\'':
		if s.quote == 0 {
			s.quote = '\''
		} else {
			s.text.WriteByte(ch)
		}
	case '$':
		return s.expansion(str, i)
	case '\\':
		return s.escape(str, i, opens)
	default:
		s.text.WriteByte(ch)
	}
	return 0
}

func (s *envSplitter) single(str string, i int) int {
	ch := str[i]
	if ch == '\'' {
		s.quote = 0
		return 0
	}
	if ch == '\\' && i+1 < len(str) && (str[i+1] == '\\' || str[i+1] == '\'') {
		s.text.WriteByte(str[i+1])
		return 1
	}
	s.text.WriteByte(ch)
	return 0
}

func (s *envSplitter) expansion(str string, i int) int {
	m := envName.FindString(str[i+1:])
	if m == "" {
		s.bad = true
		return 0
	}
	s.text.WriteString("$" + m)
	s.dynamic = true
	return len(m)
}

var envControl = map[byte]byte{'f': '\f', 'n': '\n', 'r': '\r', 't': '\t', 'v': '\v'}

func (s *envSplitter) escape(str string, i int, opens bool) int {
	if i+1 >= len(str) {
		s.bad = true
		return 0
	}
	next := str[i+1]
	control, isControl := envControl[next]
	switch {
	case next == '_':
		s.underscore(opens)
	case next == 'c':
		s.cut(opens)
	case isControl:
		s.text.WriteByte(control)
	case strings.IndexByte("#$\"'\\", next) >= 0:
		s.text.WriteByte(next)
	default:
		s.bad = true
	}
	return 1
}

// underscore is \_: a space inside double quotes, a word break outside them.
func (s *envSplitter) underscore(opens bool) {
	switch {
	case s.quote != 0:
		s.text.WriteByte(' ')
	case opens:
		s.open = false
	default:
		s.end()
	}
}

// cut is \c: the rest of the string is dropped. env refuses it inside double quotes.
func (s *envSplitter) cut(opens bool) {
	if s.quote != 0 {
		s.bad = true
		return
	}
	if opens {
		s.open = false
	}
	s.end()
	s.stop = true
}
