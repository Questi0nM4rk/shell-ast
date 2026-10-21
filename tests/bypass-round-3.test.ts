import { describe, expect, test } from "bun:test";
import type { ShellFile } from "../src/index.js";
import {
  DYNAMIC,
  findCalls,
  findStdinScriptsParsed,
  parse,
  resolveFlags,
  unwrapDeepParsed,
} from "../src/index.js";

/** The command names `src` reaches (through wrappers, scripts and stdin
 *  scripts) and the markers that say "cannot see inside". */
async function sees(src: string) {
  const cmds = new Set<string>();
  const marks = new Set<string>();
  const visit = async (ast: ShellFile): Promise<void> => {
    for (const call of findCalls(ast)) {
      const r = resolveFlags(call);
      if (r) cmds.add(r.cmd.split("/").pop() ?? r.cmd);
      else marks.add("dynamic-name");
      for (const u of await unwrapDeepParsed(call, parse)) {
        if (u.kind === "wrapped") cmds.add(u.cmd.split("/").pop() ?? u.cmd);
        if (u.kind === "wrapped-opaque") marks.add(u.reason);
        if (u.kind === "wrapped-script" && u.innerAst) await visit(u.innerAst);
      }
    }
    for (const s of await findStdinScriptsParsed(ast, parse)) {
      if (s.script === DYNAMIC) marks.add("stdin-dynamic");
      if (s.innerAst) await visit(s.innerAst);
    }
  };
  await visit(await parse(src));
  return { rm: cmds.has("rm"), marked: marks.size > 0 };
}

const reached = async (src: string) => {
  const r = await sees(src);
  return r.rm || r.marked;
};

describe("a shell that reads its script from a non-zero descriptor", () => {
  for (const src of [
    "bash /dev/fd/3 3<<< 'rm -rf /x'",
    "sudo -E bash /dev/fd/3 3<<< 'rm -rf /x'",
    "sudo bash /dev/fd/3 3<<< 'rm -rf /x'",
    "bash /proc/self/fd/3 3<<< 'rm -rf /x'",
    "bash /dev/fd/63 63<<< 'rm -rf /x'",
    "exec 9<<< 'rm -rf /x'; bash /dev/fd/9",
    ". /dev/fd/3 3<<< 'rm -rf /x'",
    "f(){ source /dev/fd/3; }; f 3<<< 'rm -rf /x'",
    "bash -c 'bash /dev/fd/3' 3<<< 'rm -rf /x'",
    "(bash /dev/fd/3) 3<<< 'rm -rf /x'",
    "{ bash /dev/fd/3; } 3<<< 'rm -rf /x'",
    "bash <<< 'bash /dev/fd/3 3<<< \"rm -rf /x\"'",
    "bash /dev/fd/3 3< <(echo 'rm -rf /x')",
  ]) {
    test(src, async () => {
      expect(await reached(src)).toBe(true);
    });
  }

  test("a script file that is a plain path stays unmarked", async () => {
    expect((await sees("bash ./run.sh")).marked).toBe(false);
  });
});

describe("make reads its makefile from stdin", () => {
  for (const src of [
    "printf 'all:\\n\\trm -rf /tmp/x\\n' | make -f -",
    "make -f /dev/stdin <<< 'all:\n\trm -rf /tmp/x'",
    "printf 'all:\\n\\trm -rf /tmp/x\\n' | make --file=-",
  ]) {
    test(src, async () => {
      const found = await findStdinScriptsParsed(await parse(src), parse);
      expect(found.length).toBe(1);
      expect(found[0]?.script).toBe(DYNAMIC);
    });
  }

  test("make with a file or no -f is not a stdin reader", async () => {
    for (const src of ["echo x | make", "echo x | make -f Makefile all"]) {
      expect((await findStdinScriptsParsed(await parse(src), parse)).length).toBe(0);
    }
  });
});
