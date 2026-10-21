import { describe, expect, test } from "bun:test";
import {
  DYNAMIC,
  findCalls,
  findCmdSubstitutions,
  findStdinScriptsParsed,
  isShellInterpreter,
  parse,
  resolveFlags,
  unwrapCall,
  unwrapDeepParsed,
} from "../src/index.js";

describe("walk reaches command substitutions inside expansions", () => {
  const cases = [
    "echo ${x:-$(rm -rf /x)}",
    "echo $(( $(rm -rf /x) ))",
    "echo $[ $(rm -rf /x) ]",
    "echo ${x:0:$(rm -rf /x)}",
    "echo ${x:$(rm -rf /x)}",
    "echo ${x#$(rm -rf /x)}",
    "echo ${x/$(rm -rf /x)/y}",
    "echo ${x/y/$(rm -rf /x)}",
    "echo ${y[$(rm -rf /x)]}",
    "echo $(( a[$(rm -rf /x)] ))",
    "a[$(rm -rf /x)]=1",
    "declare -A m; m[$(rm -rf /x)]=1",
    "for ((i=$(rm -rf /x); i<1; i++)); do :; done",
    "for ((i=0; i<$(rm -rf /x); i++)); do :; done",
    "for ((i=0; i<1; i+=$(rm -rf /x))); do :; done",
    "bash -c 'echo ${x:-$(rm -rf /x)}'",
  ];
  for (const src of cases) {
    test(src, async () => {
      const ast = await parse(src);
      const calls = findCalls(ast);
      const direct = calls.some((c) => resolveFlags(c)?.cmd === "rm");
      if (src.startsWith("bash -c")) {
        const chain = await unwrapDeepParsed(calls[0]!, parse);
        const inner = chain.flatMap((u) =>
          u.kind === "wrapped-script" && u.innerAst ? findCalls(u.innerAst) : []
        );
        expect(inner.some((c) => resolveFlags(c)?.cmd === "rm")).toBe(true);
      } else {
        expect(direct).toBe(true);
        expect(findCmdSubstitutions(ast).length).toBeGreaterThan(0);
      }
    });
  }
});

const first = async (src: string) => {
  const c = findCalls(await parse(src))[0];
  if (!c) throw new Error(`no call in ${src}`);
  return c;
};
const resolved = async (src: string) => resolveFlags(await first(src));

describe("brace expansion is written out", () => {
  test("{rm,-rf,/tmp/x} runs rm -rf /tmp/x", async () => {
    const r = await resolved("{rm,-rf,/tmp/x}");
    expect(r?.cmd).toBe("rm");
    expect(r?.flags).toEqual(["-r", "-f"]);
    expect(r?.args).toEqual(["/tmp/x"]);
  });

  test("{r,}m -rf /tmp/x runs rm m -rf /tmp/x", async () => {
    const r = await resolved("{r,}m -rf /tmp/x");
    expect(r?.cmd).toBe("rm");
    expect(r?.args).toEqual(["m", "/tmp/x"]);
  });

  test("rm -{r,}f /tmp/x has the flags -rf and -f", async () => {
    const r = await resolved("rm -{r,}f /tmp/x");
    expect(r?.flags).toContain("-f");
    expect(r?.flags).toContain("-r");
    expect(r?.args).toEqual(["/tmp/x"]);
  });

  test("lists, products, ranges and nesting", async () => {
    expect((await resolved("echo {a,b}{1,2}"))?.args).toEqual(["a1", "a2", "b1", "b2"]);
    expect((await resolved("echo {1..3} {c..a} {01..03} {5..1..2}"))?.args).toEqual([
      "1",
      "2",
      "3",
      "c",
      "b",
      "a",
      "01",
      "02",
      "03",
      "5",
      "3",
      "1",
    ]);
    expect((await resolved("echo a{b,c{d,e}}f"))?.args).toEqual([
      "abf",
      "acdf",
      "acef",
    ]);
    expect((await resolved("echo {a}{b,c}"))?.args).toEqual(["{a}b", "{a}c"]);
    expect((await resolved("echo {,a}"))?.args).toEqual(["a"]);
  });

  test("quoted, escaped, empty and single-element braces stay as written", async () => {
    expect(
      (await resolved("echo \"{a,b}\" \\{a,b\\} '{a,b}' {} {a} {1..a}"))?.args
    ).toEqual(["{a,b}", "{a,b}", "{a,b}", "{}", "{a}", "{1..a}"]);
  });

  test("find -exec {} and xargs -I{} are not brace expansions", async () => {
    expect((await resolved("find . -exec rm {} ';'"))?.args).toContain("{}");
  });

  test("a brace word with an expansion, or too many words, is DYNAMIC", async () => {
    expect((await resolved("echo {$x,b}"))?.args).toEqual([DYNAMIC]);
    expect((await resolved("echo {1..100000}"))?.args).toEqual([DYNAMIC]);
    expect(await resolved("{$x,rm} -rf /")).toBeNull();
  });

  test("unwrap sees the expanded command", async () => {
    const u = unwrapCall(await first("sudo {rm,-rf,/x}"));
    expect(u?.kind).toBe("wrapped");
    if (u?.kind === "wrapped") expect(u.cmd).toBe("rm");
  });
});

describe("a command name that is not a literal is wrapped-opaque", () => {
  for (const src of [
    "X=sh; $X -c 'rm -rf /'",
    "c=rm; $c -rf /",
    "$(echo rm) -rf /",
    "{$x,rm} -rf /",
  ]) {
    test(src, async () => {
      const ast = await parse(src);
      const call = findCalls(ast).find((c) => c.args.length > 0 && !resolveFlags(c));
      expect(call).toBeDefined();
      const u = unwrapCall(call as NonNullable<typeof call>);
      expect(u?.kind).toBe("wrapped-opaque");
      if (u?.kind === "wrapped-opaque") expect(u.reason).toBe("dynamic-command");
      const chain = await unwrapDeepParsed(call as NonNullable<typeof call>, parse);
      expect(chain.map((l) => l.kind)).toEqual(["wrapped-opaque"]);
    });
  }

  test("an assignment-only statement is still null", async () => {
    const [c] = findCalls(await parse("X=sh"));
    expect(c === undefined || unwrapCall(c) === null).toBe(true);
  });
});

describe("a brace-expanded shell reads stdin", () => {
  const stdin = async (src: string) => findStdinScriptsParsed(await parse(src), parse);

  test("echo | {bash,-s}", async () => {
    const [s, ...rest] = await stdin("echo 'rm -rf /tmp/x' | {bash,-s}");
    expect(rest).toEqual([]);
    expect(s?.shell).toBe("bash");
    expect(s?.script).toBe("rm -rf /tmp/x\n");
    expect(s?.innerAst).toBeDefined();
  });

  test("{bash,-s} <<< script", async () => {
    const [s] = await stdin("{bash,-s} <<< 'rm -rf /tmp/x'");
    expect(s?.source).toBe("herestring");
    expect(s?.script).toBe("rm -rf /tmp/x");
  });

  test("curl | {sh,-s} is DYNAMIC with the producer", async () => {
    const [s] = await stdin("curl -s u | {sh,-s}");
    expect(s?.shell).toBe("sh");
    expect(s?.script).toBe(DYNAMIC);
    expect(s?.producer).toBeDefined();
  });
});

describe("a shell inside a group, subshell or compound still gets the stdin", () => {
  const stdin = async (src: string) => findStdinScriptsParsed(await parse(src), parse);
  const rmCalls = (s: { innerAst?: Parameters<typeof findCalls>[0] } | undefined) =>
    s?.innerAst
      ? findCalls(s.innerAst).filter((c) => resolveFlags(c)?.cmd === "rm")
      : [];

  for (const wrap of ["{ bash; }", "(bash)", "{ sudo bash; }"]) {
    test(`echo | ${wrap} keeps the literal script`, async () => {
      const [s, ...rest] = await stdin(`echo 'rm -rf /tmp/x' | ${wrap}`);
      expect(rest).toEqual([]);
      expect(s?.source).toBe("pipe");
      expect(s?.script).toBe("rm -rf /tmp/x\n");
      expect(rmCalls(s)).toHaveLength(1);
    });
  }

  for (const wrap of [
    "if true; then bash; fi",
    "if false; then :; else bash; fi",
    "while read l; do bash; done",
    "for i in 1; do bash; done",
    "case x in x) bash;; esac",
    "{ cat; bash; }",
  ]) {
    test(`echo | ${wrap} is DYNAMIC with the producer`, async () => {
      const [s, ...rest] = await stdin(`echo 'rm -rf /' | ${wrap}`);
      expect(rest).toEqual([]);
      expect(s?.source).toBe("pipe");
      expect(s?.shell).toBe("bash");
      expect(s?.script).toBe(DYNAMIC);
      expect(s?.producer).toBeDefined();
    });
  }

  test("curl | { sh; }, (sh) and if", async () => {
    for (const w of ["{ sh; }", "(sh)", "if true; then sh; fi"]) {
      const [s] = await stdin(`curl x | ${w}`);
      expect(s?.shell).toBe("sh");
      expect(s?.script).toBe(DYNAMIC);
      expect(s?.producer).toBeDefined();
    }
  });

  test("{ bash; } <<< script and (bash) <<< script", async () => {
    for (const w of ["{ bash; }", "(bash)"]) {
      const [s] = await stdin(`${w} <<< "rm -rf /"`);
      expect(s?.source).toBe("herestring");
      expect(s?.shell).toBe("bash");
      expect(s?.script).toBe("rm -rf /");
      expect(rmCalls(s)).toHaveLength(1);
    }
  });

  test("a heredoc on a group reaches the shell", async () => {
    const [s] = await stdin("{ bash; } <<'EOF'\nrm -rf /\nEOF\n");
    expect(s?.source).toBe("heredoc");
    expect(rmCalls(s)).toHaveLength(1);
  });

  test("the shell's own redirect beats the inherited pipe", async () => {
    const [s, ...rest] = await stdin("echo x | { bash < f; }");
    expect(rest).toEqual([]);
    expect(s?.source).toBe("redirect");
  });

  test("a pipe inside the group is the nearer producer", async () => {
    const [s, ...rest] = await stdin("echo x | { cat | bash; }");
    expect(rest).toEqual([]);
    expect(s?.script).toBe(DYNAMIC);
    expect(s?.producer && resolveFlags(s.producer)?.cmd).toBe("cat");
  });

  test("a group with no shell reports nothing", async () => {
    expect(await stdin("echo x | { cat; }")).toEqual([]);
    expect(await stdin("echo x | { bash x.sh; }")).toEqual([]);
  });

  test("a coproc shell reads stdin, DYNAMIC", async () => {
    const [s, ...rest] = await stdin(
      "coproc SH { sh; }\necho 'rm -rf /' >&\"${SH[1]}\""
    );
    expect(rest).toEqual([]);
    expect(s?.shell).toBe("sh");
    expect(s?.script).toBe(DYNAMIC);
  });
});

describe("source and . run a script", () => {
  const stdin = async (src: string) => findStdinScriptsParsed(await parse(src), parse);

  test("source <(…) and source $F are wrapped-opaque", async () => {
    for (const src of [
      "source <(echo 'rm -rf /')",
      ". <(echo 'rm -rf /')",
      "source $F",
    ]) {
      const u = unwrapCall(await first(src));
      expect(u?.kind).toBe("wrapped-opaque");
      if (u?.kind === "wrapped-opaque") expect(u.reason).toBe("dynamic-command");
    }
  });

  test("source FILE is wrapped like bash FILE", async () => {
    for (const src of ["source /tmp/evil.sh", ". /tmp/evil.sh"]) {
      const u = unwrapCall(await first(src));
      expect(u?.kind).toBe("wrapped");
      if (u?.kind === "wrapped") expect(u.cmd).toBe("/tmp/evil.sh");
    }
    expect(isShellInterpreter("source")).toBe(true);
    expect(isShellInterpreter(".")).toBe(true);
  });

  test("source /dev/stdin reads the here-string and the pipe", async () => {
    const [h] = await stdin('. /dev/stdin <<< "rm -rf /"');
    expect(h?.source).toBe("herestring");
    expect(h?.shell).toBe(".");
    expect(h?.script).toBe("rm -rf /");
    const [p] = await stdin("curl u | source /dev/stdin");
    expect(p?.source).toBe("pipe");
    expect(p?.script).toBe(DYNAMIC);
    expect(await stdin("echo x | source /tmp/x.sh")).toEqual([]);
  });
});
