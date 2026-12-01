package shellast

// handSpecs are the command specs written by hand, for programs whose --help is not a table the
// generator of specs_gnu.go can read. Each holds only the options listed here: an option it does
// not name is reported with the reason unknown-option, never guessed.
var handSpecs = []Spec{
	{Program: "echo", Dialect: POSIX, Options: []OptionSpec{
		{ID: "n", Short: []string{"n"}}, {ID: "e", Short: []string{"e"}}, {ID: "E", Short: []string{"E"}},
	}},
	{
		Program: "git", Dialect: GNU,
		Options: []OptionSpec{
			{ID: "directory", Short: []string{"C"}, Value: Required},
			{ID: "config", Short: []string{"c"}, Value: Required},
			{ID: "git-dir", Long: []string{"git-dir"}, Value: Required},
			{ID: "work-tree", Long: []string{"work-tree"}, Value: Required},
			{ID: "namespace", Long: []string{"namespace"}, Value: Required},
			{ID: "paginate", Short: []string{"p"}, Long: []string{"paginate"}},
			{ID: "no-pager", Short: []string{"P"}, Long: []string{"no-pager"}},
			{ID: "bare", Long: []string{"bare"}},
			{ID: "help", Short: []string{"h"}, Long: []string{"help"}},
			{ID: "version", Short: []string{"v"}, Long: []string{"version"}},
		},
		Subcommands: []Spec{
			{Program: "push", Dialect: GNU, Options: []OptionSpec{
				{ID: "force", Short: []string{"f"}, Long: []string{"force"}},
				{ID: "force-with-lease", Long: []string{"force-with-lease"}, Value: Optional},
				{ID: "force-if-includes", Long: []string{"force-if-includes"}},
				{ID: "all", Long: []string{"all", "branches"}},
				{ID: "mirror", Long: []string{"mirror"}},
				{ID: "tags", Long: []string{"tags"}},
				{ID: "follow-tags", Long: []string{"follow-tags"}},
				{ID: "delete", Short: []string{"d"}, Long: []string{"delete"}},
				{ID: "prune", Long: []string{"prune"}},
				{ID: "dry-run", Short: []string{"n"}, Long: []string{"dry-run"}},
				{ID: "set-upstream", Short: []string{"u"}, Long: []string{"set-upstream"}},
				{ID: "push-option", Short: []string{"o"}, Long: []string{"push-option"}, Value: Required},
				{ID: "repo", Long: []string{"repo"}, Value: Required},
				{ID: "atomic", Long: []string{"atomic"}},
				{ID: "no-verify", Long: []string{"no-verify"}},
				{ID: "quiet", Short: []string{"q"}, Long: []string{"quiet"}},
				{ID: "verbose", Short: []string{"v"}, Long: []string{"verbose"}},
			}},
			{Program: "commit", Dialect: GNU, Options: []OptionSpec{
				{ID: "all", Short: []string{"a"}, Long: []string{"all"}},
				{ID: "message", Short: []string{"m"}, Long: []string{"message"}, Value: Required},
				{ID: "file", Short: []string{"F"}, Long: []string{"file"}, Value: Required},
				{ID: "amend", Long: []string{"amend"}},
				{ID: "no-edit", Long: []string{"no-edit"}},
				{ID: "no-verify", Short: []string{"n"}, Long: []string{"no-verify"}},
				{ID: "allow-empty", Long: []string{"allow-empty"}},
				{ID: "signoff", Short: []string{"s"}, Long: []string{"signoff"}},
				{ID: "quiet", Short: []string{"q"}, Long: []string{"quiet"}},
				{ID: "verbose", Short: []string{"v"}, Long: []string{"verbose"}},
			}},
		},
	},
}

// BuiltinSpecs returns the command specs every call starts from. A caller may pass any of them
// back, changed or not.
func BuiltinSpecs() []Spec { return builtinSpecs() }

// builtinSpecs is the set every call starts from.
func builtinSpecs() []Spec {
	out := make([]Spec, 0, len(gnuSpecs)+len(handSpecs)+len(wrapperOptions)+len(shellSpecs)+len(opaqueWrappers))
	out = append(out, gnuSpecs...)
	out = append(out, handSpecs...)
	for _, s := range wrapperOptions {
		runs := wrapperRuns[s.Program]
		s.Runs = &runs
		out = append(out, s)
	}
	out = append(out, shellSpecs...)
	out = append(out, plainWrappers...)
	for _, name := range opaqueWrappers {
		out = append(out, Spec{Program: name, Dialect: POSIX, Runs: &Runs{Kind: RunsOpaque}})
	}
	return out
}
