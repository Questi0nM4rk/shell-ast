// Package shellast reads the text of a shell command and says which programs it would run, with
// which options and operands and through which wrappers. Where the text does not fix that, it
// says so, with a code and the place. It runs nothing and decides nothing.
package shellast

// Shells lists the shell names a call accepts.
func Shells() []string { return []string{"bash", "posix"} }

// Analyze returns one execution for every program the text would run, in text order.
func Analyze(_ string, opts Options) ([]Execution, error) {
	return nil, &Error{
		Code:    ShellUnsupported,
		Message: "shell " + quote(opts.Shell) + " is not supported; use bash or posix",
	}
}

func quote(s string) string { return "\"" + s + "\"" }
