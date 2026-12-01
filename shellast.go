// Package shellast reads the text of a shell command and says which programs it would run, with
// which options and operands and through which wrappers. Where the text does not fix that, it
// says so, with a code and the place. It runs nothing and decides nothing.
package shellast

import "mvdan.cc/sh/v3/syntax"

// Shells lists the shell names a call accepts.
func Shells() []string { return []string{"bash", "posix"} }

// Analyze returns one execution for every program the text would run, in text order.
func Analyze(text string, opts Options) ([]Execution, error) {
	file, err := parse(text, opts.Shell)
	if err != nil {
		return nil, err
	}
	specs, specErr := newSpecSet(opts.Specs)
	if specErr != nil {
		return nil, specErr
	}
	a := &analyzer{
		src: text, shell: opts.Shell, posix: opts.Shell == "posix", out: []Execution{},
		funcs: map[string]*syntax.FuncDecl{}, st: newState(opts.Vars), specs: specs,
	}
	a.stmts(file.Stmts)
	return a.out, nil
}

func quote(s string) string { return "\"" + s + "\"" }
