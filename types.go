package shellast

// Certainty says how much of an execution the text fixes.
type Certainty string

// The four certainties, from most to least sure.
const (
	// Exact: the program and every word are fixed by the text.
	Exact Certainty = "exact"
	// Dynamic: the program is fixed and at least one word is not.
	Dynamic Certainty = "dynamic"
	// NoSpec: the program is fixed and has no command spec, so its options are as written.
	NoSpec Certainty = "no-spec"
	// Opaque: the program, or a script that will run, is not fixed.
	Opaque Certainty = "opaque"
)

// ReasonCode names why an execution is not exact. The list is closed.
type ReasonCode string

// The reason codes.
const (
	DynamicWord     ReasonCode = "dynamic-word"
	DynamicProgram  ReasonCode = "dynamic-program"
	OpaqueScript    ReasonCode = "opaque-script"
	StdinScript     ReasonCode = "stdin-script"
	UnknownOption   ReasonCode = "unknown-option"
	AmbiguousAbbrev ReasonCode = "ambiguous-abbrev"
	MissingValue    ReasonCode = "missing-value"
	NoSpecReason    ReasonCode = "no-spec"
	StateUnknown    ReasonCode = "state-unknown"
	StepLimit       ReasonCode = "step-limit"
)

// Place says which part of an execution a reason applies to.
type Place string

// The places.
const (
	AtProgram   Place = "program"
	AtOption    Place = "option"
	AtOperand   Place = "operand"
	AtScript    Place = "script"
	AtCondition Place = "condition"
)

// Span is a range of bytes in the analysed text, End not included.
type Span struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

// ValueKind says whether the text fixes a value.
type ValueKind string

// The value kinds.
const (
	Literal      ValueKind = "literal"
	DynamicValue ValueKind = "dynamic"
)

// Value is one word. For a literal, Text is the value the program receives. For a dynamic
// value, Text is the word as written.
type Value struct {
	Kind ValueKind `json:"kind"`
	Text string    `json:"text"`
}

// OptionUse is every use of one option in one execution.
type OptionUse struct {
	Count  int     `json:"count"`
	Values []Value `json:"values"`
}

// Via is one wrapper around an execution and what it changes.
type Via struct {
	Program string           `json:"program"`
	RunAs   *Value           `json:"runAs,omitempty"`
	Dir     *Value           `json:"dir,omitempty"`
	Env     map[string]Value `json:"env,omitempty"`
	Unset   []string         `json:"unset,omitempty"`
}

// IO is the files the redirects of an execution touch.
type IO struct {
	Reads   []Value `json:"reads"`
	Writes  []Value `json:"writes"`
	Appends []Value `json:"appends"`
}

// Context says where in the text an execution stands.
type Context struct {
	Pipeline     bool `json:"pipeline,omitempty"`
	Subshell     bool `json:"subshell,omitempty"`
	Background   bool `json:"background,omitempty"`
	Substitution bool `json:"substitution,omitempty"`
	Function     bool `json:"function,omitempty"`
}

// Reason is one thing that keeps an execution from being exact, with its place in the text.
type Reason struct {
	Code ReasonCode `json:"code"`
	Span Span       `json:"span"`
	Text string     `json:"text"`
	At   Place      `json:"at"`
	// Index is the position of the operand, set only when At is AtOperand.
	Index *int `json:"index,omitempty"`
}

// Execution is one program the text would run.
type Execution struct {
	Program    string               `json:"program"`
	Subcommand []string             `json:"subcommand"`
	Options    map[string]OptionUse `json:"options"`
	Operands   []Value              `json:"operands"`
	Argv       []Value              `json:"argv"`
	Via        []Via                `json:"via"`
	IO         IO                   `json:"io"`
	Env        map[string]Value     `json:"env"`
	Context    Context              `json:"context"`
	Certainty  Certainty            `json:"certainty"`
	Reasons    []Reason             `json:"reasons"`
	Span       Span                 `json:"span"`
}

// Options are the inputs of a call beside the text.
type Options struct {
	// Shell names the shell the text is written for: "bash" or "posix". It is never detected.
	Shell string `json:"shell"`
	// Vars are the only variables whose values are known at the start.
	Vars map[string]string `json:"vars,omitempty"`
	// Specs are added over the built-in command specs. A spec replaces the built-in spec of the
	// same program whole.
	Specs []Spec `json:"specs,omitempty"`
}

// ErrorCode names why a call returned no analysis. The list is closed.
type ErrorCode string

// The error codes.
const (
	ParseSyntax      ErrorCode = "parse-syntax"
	ParseSize        ErrorCode = "parse-size"
	SpecInvalid      ErrorCode = "spec-invalid"
	ShellUnsupported ErrorCode = "shell-unsupported"
)

// Error is the one error type a call returns.
type Error struct {
	Code    ErrorCode `json:"code"`
	Line    int       `json:"line,omitempty"`
	Column  int       `json:"column,omitempty"`
	Path    string    `json:"path,omitempty"`
	Message string    `json:"message"`
}

func (e *Error) Error() string { return string(e.Code) + ": " + e.Message }
