import { describe, expect, test } from "bun:test";
import {
  findCalls,
  findCmdSubstitutions,
  parse,
  resolveFlags,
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
