package shellast

import "strings"

// words reads the words of a command against its spec: options under their canonical names,
// subcommand words, operands.
type words struct {
	b     *builder
	spec  Spec
	args  []arg
	i     int
	done  bool  // every later word is an operand
	head  *head // set while the own words of a wrapper are read
	start int   // index of the word being read, before it took a value from the next one
}

// specified fills the words of a command whose program has a spec.
func (b *builder) specified(spec Spec, args []arg) {
	w := &words{b: b, spec: spec, args: args}
	for w.i = 0; w.i < len(args); w.i++ {
		w.start = w.i
		w.word(args[w.i])
	}
}

func (w *words) word(v arg) {
	switch {
	case w.done, v.Kind != Literal, v.Text == "-", !strings.HasPrefix(v.Text, "-"):
		w.operand(v)
	case v.Text == "--":
		w.done = true
	case strings.HasPrefix(v.Text, "--"):
		w.long(v)
	default:
		w.cluster(v)
	}
}

func (w *words) operand(v arg) {
	if w.head != nil {
		w.head.own(w, v)
		return
	}
	if !w.done && v.Kind == Literal {
		if sub, ok := w.spec.subcommand(v.Text); ok {
			w.spec = sub
			w.b.exec.Subcommand = append(w.b.exec.Subcommand, v.Text)
			return
		}
	}
	w.b.operand(v)
	if w.spec.Dialect == POSIX {
		w.done = true
	}
}

// unknown keeps an option the spec does not name, as written.
func (w *words) unknown(code ReasonCode, v arg) {
	w.b.option(v.Text)
	w.b.reason(code, AtOption, v)
}

// next takes the following word as the value of an option.
func (w *words) next(opt OptionSpec, from arg) {
	if w.i+1 >= len(w.args) {
		w.b.option(opt.ID)
		w.b.reason(MissingValue, AtOption, from)
		return
	}
	w.i++
	value := w.args[w.i]
	if value.Kind != Literal {
		w.b.reason(DynamicWord, AtOption, value)
		if w.head != nil {
			// The word may expand to nothing, and then the option takes the word after it.
			w.head.unsure = true
		}
	}
	w.value(opt, value)
}

// value records the value of an option, and for a wrapper the word that gave it.
func (w *words) value(opt OptionSpec, v arg) {
	w.b.option(opt.ID, v.Value)
	if w.head != nil {
		w.head.last[opt.ID] = v
		if _, seen := w.head.first[opt.ID]; !seen {
			w.head.first[opt.ID] = v
			w.head.at[opt.ID] = [2]int{w.start + 1, w.i + 2}
		}
	}
}

// attached is a value written in the same word as its option.
func attached(from arg, text string) arg {
	return arg{Value: Value{Kind: Literal, Text: text}, span: from.span, raw: from.raw}
}

func (w *words) long(v arg) {
	name, value, isAttached := strings.Cut(v.Text[2:], "=")
	opt, found, unique := w.spec.long(name)
	switch {
	case !unique:
		w.unknown(AmbiguousAbbrev, v)
	case !found, isAttached && opt.Value == None:
		w.unknown(UnknownOption, v)
	case isAttached:
		w.value(opt, attached(v, value))
	case opt.Value == Required:
		w.next(opt, v)
	default:
		w.b.option(opt.ID)
	}
}

// cluster reads one word of short options: -rf, -uroot, -u root.
func (w *words) cluster(v arg) {
	letters := v.Text[1:]
	for at := 0; at < len(letters); at++ {
		opt, ok := w.spec.short(letters[at : at+1])
		if !ok {
			w.unknown(UnknownOption, v)
			return
		}
		rest := letters[at+1:]
		switch {
		case opt.Value == None, opt.Value == Optional && rest == "":
			w.b.option(opt.ID)
			continue
		case rest != "":
			w.value(opt, attached(v, rest))
		default:
			w.next(opt, v)
		}
		return
	}
}
