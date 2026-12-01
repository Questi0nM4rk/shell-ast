package shellast

// wrapperRuns says what each program of wrapperOptions runs. The options themselves are
// generated from the programs' own --help in specs_wrappers.go.
var wrapperRuns = map[string]Runs{
	"sudo": {
		Kind: RunsRest, RunAs: "user", Dir: "chdir", Shell: []string{"shell", "login"},
		// With a command, -k only drops the cached credentials and the command still runs.
		Nothing: []string{"help", "version", "list", "validate", "edit", "remove-timestamp"},
	},
	"env": {
		Kind: RunsRest, Assignments: true, Split: "split-string", Unset: "unset", Dir: "chdir",
		// env refuses -0 with a command; --help and --version print and exit.
		Nothing: []string{"help", "version", "null"},
	},
	"timeout": {Kind: RunsRest, Skip: 1, Nothing: []string{"help", "version"}},
	"nice":    {Kind: RunsRest, Nothing: []string{"help", "version"}},
	"nohup":   {Kind: RunsRest, Nothing: []string{"help", "version"}},
	"stdbuf":  {Kind: RunsRest, Nothing: []string{"help", "version"}},
	"setsid":  {Kind: RunsRest, Nothing: []string{"help", "version"}},
	"chroot":  {Kind: RunsRest, Skip: 1, Nothing: []string{"help", "version"}},
	"xargs": {
		Kind: RunsRest, Appends: true, Default: "echo", Placeholder: []string{"I", "replace"},
		Nothing: []string{"help", "version"},
	},
}

// shellOptions are the options of a POSIX shell and of bash. A shell given an option it does
// not have fails to start, so a superset reports nothing that would not run.
var shellOptions = []OptionSpec{
	{ID: "c", Short: []string{"c"}},
	{ID: "s", Short: []string{"s"}},
	{ID: "i", Short: []string{"i"}},
	{ID: "l", Short: []string{"l"}, Long: []string{"login"}},
	{ID: "a", Short: []string{"a"}},
	{ID: "b", Short: []string{"b"}},
	{ID: "e", Short: []string{"e"}},
	{ID: "f", Short: []string{"f"}},
	{ID: "h", Short: []string{"h"}},
	{ID: "k", Short: []string{"k"}},
	{ID: "m", Short: []string{"m"}},
	{ID: "n", Short: []string{"n"}},
	{ID: "p", Short: []string{"p"}},
	{ID: "r", Short: []string{"r"}, Long: []string{"restricted"}},
	{ID: "t", Short: []string{"t"}},
	{ID: "u", Short: []string{"u"}},
	{ID: "v", Short: []string{"v"}, Long: []string{"verbose"}},
	{ID: "x", Short: []string{"x"}},
	{ID: "B", Short: []string{"B"}},
	{ID: "C", Short: []string{"C"}},
	{ID: "E", Short: []string{"E"}},
	{ID: "H", Short: []string{"H"}},
	{ID: "P", Short: []string{"P"}},
	{ID: "T", Short: []string{"T"}},
	{ID: "D", Short: []string{"D"}, Long: []string{"dump-strings"}},
	{ID: "o", Short: []string{"o"}, Value: Required},
	{ID: "O", Short: []string{"O"}, Value: Required},
	{ID: "rcfile", Long: []string{"rcfile", "init-file"}, Value: Required},
	{ID: "norc", Long: []string{"norc"}},
	{ID: "noprofile", Long: []string{"noprofile"}},
	{ID: "posix", Long: []string{"posix"}},
	{ID: "noediting", Long: []string{"noediting"}},
	{ID: "debugger", Long: []string{"debugger"}},
	{ID: "pretty-print", Long: []string{"pretty-print"}},
	{ID: "dump-po-strings", Long: []string{"dump-po-strings"}},
	{ID: "help", Long: []string{"help"}},
	{ID: "version", Long: []string{"version"}},
}

func shell(name string) Spec {
	return Spec{
		Program: name, Dialect: POSIX, Options: shellOptions,
		Runs: &Runs{Kind: RunsScript, Flag: "c", Stdin: true, Fresh: true, Nothing: []string{"help", "version"}},
	}
}

// shellSpecs are the shells whose command line this package reads.
var shellSpecs = []Spec{shell("sh"), shell("bash"), shell("dash"), shell("ash")}

// plainWrappers are the builtins and programs that run a command and have few options.
var plainWrappers = []Spec{
	{Program: "eval", Dialect: POSIX, Runs: &Runs{Kind: RunsScript, Join: true}},
	{Program: "builtin", Dialect: POSIX, Runs: &Runs{Kind: RunsRest, Inline: true}},
	{
		Program: "command", Dialect: POSIX,
		Options: []OptionSpec{{ID: "p", Short: []string{"p"}}, {ID: "v", Short: []string{"v"}}, {ID: "V", Short: []string{"V"}}},
		// command -v and -V say where a command is and run nothing.
		Runs: &Runs{Kind: RunsRest, Inline: true, Nothing: []string{"v", "V"}},
	},
	{
		Program: "exec", Dialect: POSIX,
		Options: []OptionSpec{{ID: "c", Short: []string{"c"}}, {ID: "l", Short: []string{"l"}}, {ID: "a", Short: []string{"a"}, Value: Required}},
		Runs:    &Runs{Kind: RunsRest},
	},
	{
		Program: "find", Dialect: POSIX,
		Runs: &Runs{Kind: RunsClauses, Starts: []string{"-exec", "-execdir", "-ok", "-okdir"}},
	},
}

// opaqueWrappers run a command or a script, and their command line is not read yet. Each is
// reported as opaque, so what it runs is never left out. The TypeScript registry reads them; the
// rows that hold their behaviour move here with their specs.
var opaqueWrappers = []string{
	".", "source", "busybox", "chronic", "chrt", "doas", "eatmydata", "fakeroot", "firejail", "fish",
	"flock", "gosu", "ionice", "ksh", "ltrace", "mksh", "nsenter", "parallel", "pkexec", "proxychains",
	"proxychains4", "run0", "runuser", "script", "setpriv", "sg", "ssh", "strace", "su", "systemd-run",
	"taskset", "torsocks", "trap", "unbuffer", "unshare", "valgrind", "watch", "zsh",
}
