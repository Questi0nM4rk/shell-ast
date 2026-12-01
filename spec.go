package shellast

import (
	"fmt"
	"path"
	"strings"
)

// Dialect says how a program reads its command line.
type Dialect string

// The dialects.
const (
	// GNU: an option may stand after an operand, and a long option may be shortened to a prefix
	// that names one option.
	GNU Dialect = "gnu"
	// POSIX: the first operand ends the options, and a long option is never shortened.
	POSIX Dialect = "posix"
)

// ValueMode says whether an option takes a value.
type ValueMode string

// The value modes. The empty mode is None.
const (
	None ValueMode = ""
	// Required: the value is attached, or it is the next word.
	Required ValueMode = "required"
	// Optional: the value is attached, never the next word.
	Optional ValueMode = "optional"
)

// OptionSpec is one option of a program with every spelling it has.
type OptionSpec struct {
	// ID is the canonical name the options of an execution are keyed by.
	ID string `json:"id"`
	// Short holds the one-letter spellings, without the dash.
	Short []string `json:"short,omitempty"`
	// Long holds the long spellings, without the two dashes.
	Long  []string  `json:"long,omitempty"`
	Value ValueMode `json:"value,omitempty"`
}

// Spec is the shape of one program's command line. It never says what the command means.
type Spec struct {
	// Program is the base name of the program, or the word of a subcommand.
	Program     string       `json:"program"`
	Dialect     Dialect      `json:"dialect"`
	Options     []OptionSpec `json:"options,omitempty"`
	Subcommands []Spec       `json:"subcommands,omitempty"`
	// Runs is set for a program that runs another command.
	Runs *Runs `json:"runs,omitempty"`
}

func invalid(pathTo, format string, args ...any) *Error {
	return &Error{Code: SpecInvalid, Path: pathTo, Message: pathTo + ": " + fmt.Sprintf(format, args...)}
}

// validate checks one spec and the subcommands under it. at is the path of the spec.
func (s Spec) validate(at string) *Error {
	if s.Program == "" {
		return invalid(at+".program", "a spec names its program")
	}
	if s.Dialect != GNU && s.Dialect != POSIX {
		return invalid(at+".dialect", "the dialect is %q or %q, not %q", GNU, POSIX, s.Dialect)
	}
	seen := map[string]bool{}
	for i, opt := range s.Options {
		if err := opt.validate(fmt.Sprintf("%s.options[%d]", at, i), seen); err != nil {
			return err
		}
	}
	for i, sub := range s.Subcommands {
		if err := sub.validate(fmt.Sprintf("%s.subcommands[%d]", at, i)); err != nil {
			return err
		}
	}
	if s.Runs != nil {
		return s.Runs.validate(at+".runs", s)
	}
	return nil
}

func (o OptionSpec) validate(at string, seen map[string]bool) *Error {
	if o.ID == "" {
		return invalid(at+".id", "an option has a name")
	}
	if o.Value != None && o.Value != Required && o.Value != Optional {
		return invalid(at+".value", "the value mode is %q, %q or empty, not %q", Required, Optional, o.Value)
	}
	if len(o.Short)+len(o.Long) == 0 {
		return invalid(at, "option %q has no spelling", o.ID)
	}
	if err := o.shorts(at+".short", seen); err != nil {
		return err
	}
	return o.longs(at+".long", seen)
}

func (o OptionSpec) shorts(at string, seen map[string]bool) *Error {
	for _, s := range o.Short {
		if len(s) != 1 || s == "-" {
			return invalid(at, "a short spelling is one character, not %q", s)
		}
		if err := spell(at, "-"+s, seen); err != nil {
			return err
		}
	}
	return nil
}

func (o OptionSpec) longs(at string, seen map[string]bool) *Error {
	for _, l := range o.Long {
		if l == "" || l[0] == '-' {
			return invalid(at, "a long spelling is written without dashes, not %q", l)
		}
		if err := spell(at, "--"+l, seen); err != nil {
			return err
		}
	}
	return nil
}

// spell records one spelling and refuses one that another option of the spec already has.
func spell(at, spelling string, seen map[string]bool) *Error {
	if seen[spelling] {
		return invalid(at, "%s is already the spelling of another option", spelling)
	}
	seen[spelling] = true
	return nil
}

// specSet finds the spec of a program. A caller's spec replaces the built-in one whole.
type specSet map[string]Spec

func newSpecSet(callers []Spec) (specSet, *Error) {
	set := specSet{}
	for _, s := range builtinSpecs() {
		set[s.Program] = s
	}
	for i, s := range callers {
		if err := s.validate(fmt.Sprintf("specs[%d]", i)); err != nil {
			return nil, err
		}
		set[s.Program] = s
	}
	return set, nil
}

func (set specSet) find(program string) (Spec, bool) {
	s, ok := set[path.Base(program)]
	return s, ok
}

func (s Spec) short(letter string) (OptionSpec, bool) {
	for _, opt := range s.Options {
		for _, sp := range opt.Short {
			if sp == letter {
				return opt, true
			}
		}
	}
	return OptionSpec{}, false
}

// long finds the option a long name stands for. An exact name wins. For the GNU dialect a prefix
// of exactly one option is that option; the last result is false when it names more than one.
func (s Spec) long(name string) (opt OptionSpec, found, unique bool) {
	var matches []OptionSpec
	for _, o := range s.Options {
		exact, prefix := o.matches(name)
		if exact {
			return o, true, true
		}
		if prefix && s.Dialect == GNU {
			matches = append(matches, o)
		}
	}
	if len(matches) == 1 {
		return matches[0], true, true
	}
	return OptionSpec{}, false, len(matches) == 0
}

// matches reports whether a long name is a spelling of the option, or the start of one.
func (o OptionSpec) matches(name string) (exact, prefix bool) {
	for _, l := range o.Long {
		if l == name {
			return true, false
		}
		if strings.HasPrefix(l, name) {
			prefix = true
		}
	}
	return false, prefix
}

func (s Spec) subcommand(word string) (Spec, bool) {
	for _, sub := range s.Subcommands {
		if sub.Program == word {
			return sub, true
		}
	}
	return Spec{}, false
}
