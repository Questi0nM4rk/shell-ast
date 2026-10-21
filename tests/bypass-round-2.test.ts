import { describe, expect, test } from "bun:test";
import type { ShellFile } from "../src/index.js";
import {
  DYNAMIC,
  findCalls,
  findExecCalls,
  findStdinScriptsParsed,
  isShellInterpreter,
  parse,
  resolveFlags,
  unwrapDeepParsed,
} from "../src/index.js";

/** Everything a consumer can reach from `src`: the command names it resolves
 *  (through wrappers, scripts and stdin scripts), and the markers that say
 *  "cannot see inside". */
async function reach(src: string) {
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
  return { cmds, marks };
}

/** `rm` was reached as a command, or the call was marked unreadable. */
async function sees(src: string) {
  const { cmds, marks } = await reach(src);
  return { rm: cmds.has("rm"), marked: marks.size > 0 };
}

const stdin = async (src: string) => findStdinScriptsParsed(await parse(src), parse);

describe("a glob in the command name is not a literal", () => {
  test("/bin/[r]m -rf is dynamic-command, not an unmarked literal", async () => {
    const call = findCalls(await parse("/bin/[r]m -rf /tmp/x"))[0];
    expect(call && resolveFlags(call)).toBeNull();
    expect((await sees("/bin/[r]m -rf /tmp/x")).marked).toBe(true);
    expect((await sees("sudo /bin/r? -rf /tmp/x")).marked).toBe(true);
    expect((await sees("/bin/r* -rf /tmp/x")).marked).toBe(true);
  });

  test("find -exec /bin/[r]m is marked too", async () => {
    const [find] = findCalls(await parse("find . -exec /bin/[r]m -rf {} +"));
    const exec = find ? findExecCalls(find) : [];
    expect(exec.length).toBe(1);
    expect(exec[0] && resolveFlags(exec[0].call)).toBeNull();
  });

  test("quoted, escaped and bracket-less names stay literal", async () => {
    for (const src of ["'/bin/[r]m' x", "/bin/\\[r]m x", "[ -f x ]", "[[ a ]]"]) {
      const call = findCalls(await parse(src))[0];
      if (call) expect(resolveFlags(call)).not.toBeNull();
    }
  });
});

describe("a shell that reads /dev/stdin as its script file", () => {
  for (const src of [
    "bash /dev/stdin <<< 'rm -rf /x'",
    "sh /dev/stdin <<< 'rm -rf /x'",
    "echo 'rm -rf /x' | bash /dev/stdin",
    "echo 'rm -rf /x' | sh /dev/fd/0",
    "echo 'rm -rf /x' | bash /proc/self/fd/0",
  ]) {
    test(src, async () => {
      const [s, ...rest] = await stdin(src);
      expect(rest).toEqual([]);
      expect(s?.script).not.toBe(DYNAMIC);
      expect((await sees(src)).rm).toBe(true);
    });
  }

  test("a real script file is still not a stdin shell", async () => {
    expect(await stdin("echo x | bash ./run.sh")).toEqual([]);
  });
});

describe("stdin fed into a function body", () => {
  for (const src of [
    "f(){ sh; }; echo 'rm -rf /x' | f",
    "f(){ bash; }; echo 'rm -rf /x' | f",
    "f(){ sh; }; f <<< 'rm -rf /x'",
    "f() { sh; }; echo 'rm -rf /tmp/x' | f",
    "function pipe() { sh; }; echo 'rm -rf /x' | pipe",
    "f(){ sh; }; echo 'rm -rf /x' | f",
  ]) {
    test(src, async () => {
      const found = await stdin(src);
      expect(found.length).toBe(1);
      expect((await sees(src)).rm).toBe(true);
    });
  }

  test("a function nobody feeds reads nothing", async () => {
    expect(await stdin("f(){ sh; }; f")).toEqual([]);
  });

  test("a recursive function terminates", async () => {
    expect((await stdin("f(){ f; }; echo x | f")).length).toBe(0);
  });
});

describe("exec redirecting the shell's own fd 0", () => {
  for (const src of [
    "exec 0<<< 'rm -rf /x'; bash",
    "exec 0< <(echo 'rm -rf /x'); sh -s",
    "exec 0<<< 'rm -rf /x'; sh -s",
  ]) {
    test(src, async () => {
      const found = await stdin(src);
      expect(found.length).toBe(1);
      expect(found[0]?.script).toBe(DYNAMIC);
    });
  }

  test("a shell before the exec is not fed by it", async () => {
    expect((await stdin("bash; exec 0<<< x")).length).toBe(0);
  });
});

describe("output sent to a process substitution that runs a shell", () => {
  test("echo > >(sh)", async () => {
    const [s] = await stdin("echo 'rm -rf /x' > >(sh)");
    expect(s?.script).toBe("rm -rf /x\n");
    expect((await sees("echo 'rm -rf /x' > >(sh)")).rm).toBe(true);
  });

  test("echo | tee >(sh) >/dev/null", async () => {
    const src = "echo 'rm -rf /x' | tee >(sh) >/dev/null";
    expect((await stdin(src)).length).toBe(1);
    expect((await sees(src)).rm).toBe(true);
  });

  test("nested inside bash -c", async () => {
    expect((await sees("bash -c 'echo rm -rf /x > >(sh)'")).rm).toBe(true);
  });

  test("an input substitution <(sh) is not a stdin sink", async () => {
    expect(await stdin("cat <(sh)")).toEqual([]);
  });
});

describe("sudo -s / -i with no command is a stdin shell", () => {
  for (const src of [
    "sudo -s <<< 'rm -rf /x'",
    "echo 'rm -rf /x' | sudo -s",
    "echo 'rm -rf /x' | sudo -i",
  ]) {
    test(src, async () => {
      const [s] = await stdin(src);
      expect(s?.shell).toBe("sudo");
      expect((await sees(src)).rm).toBe(true);
    });
  }

  test("sudo -s with a command is a script, not a stdin shell", async () => {
    expect(await stdin("echo x | sudo -s ls")).toEqual([]);
  });
});

describe("--command long form of su and runuser", () => {
  for (const src of [
    "su --command='rm -rf /x'",
    "su --command 'rm -rf /x'",
    "su -l --command='rm -rf /x'",
    "su root --command='rm -rf /x'",
    "su -l root --command 'rm -rf /x'",
    "runuser -l root --command='rm -rf /x'",
    "runuser --command='rm -rf /x' -u root",
  ]) {
    test(src, async () => {
      const call = findCalls(await parse(src))[0];
      if (!call) throw new Error("no call");
      const chain = await unwrapDeepParsed(call, parse);
      const script = chain.find((u) => u.kind === "wrapped-script");
      expect(script?.kind === "wrapped-script" && script.script).toBe("rm -rf /x");
      expect((await sees(src)).rm).toBe(true);
    });
  }
});

describe("editors and debuggers that run a string argument", () => {
  for (const src of [
    "vim -c '!rm -rf /x'",
    "nvim --cmd '!rm -rf /x'",
    "vim '+!rm -rf /x'",
    "gdb -batch -ex 'shell rm -rf /x'",
    "fish -C 'rm -rf /x'",
  ]) {
    test(src, async () => {
      expect((await reach(src)).marks.has("dynamic-script")).toBe(true);
    });
  }

  test("vim on a file is just vim", async () => {
    expect((await reach("vim notes.txt")).marks.size).toBe(0);
  });
});

describe("env -S with the rest of the command in the next words", () => {
  test("/usr/bin/env -S bash -c 'rm -rf /tmp/x'", async () => {
    expect((await sees("/usr/bin/env -S bash -c 'rm -rf /tmp/x'")).rm).toBe(true);
  });

  test("a trailing word with a space stays one word", async () => {
    const { cmds } = await reach("env -S sh -c 'echo a b'");
    expect(cmds.has("echo")).toBe(true);
    expect(cmds.has("a")).toBe(false);
  });

  test("a dynamic trailing word is marked, not dropped", async () => {
    expect(
      (await reach('env -S bash -c "rm -rf $X"')).marks.has("dynamic-script")
    ).toBe(true);
  });
});

describe("fish is a shell", () => {
  test("fish -c script", async () => {
    expect((await sees("fish -c 'rm -rf /tmp/x'")).rm).toBe(true);
    expect((await sees("fish --command='rm -rf /tmp/x'")).rm).toBe(true);
    expect((await sees("fish -ic 'rm -rf /tmp/x'")).rm).toBe(true);
    expect(isShellInterpreter("fish")).toBe(true);
  });

  test("fish -c with a dynamic script is opaque", async () => {
    expect((await reach('fish -c "$S"')).marks.has("dynamic-script")).toBe(true);
  });

  test("echo | fish reads a stdin script", async () => {
    const [s] = await stdin("echo 'rm -rf /tmp/x' | fish");
    expect(s?.shell).toBe("fish");
    expect((await sees("echo 'rm -rf /tmp/x' | fish")).rm).toBe(true);
  });

  test("fish script.fish is not a stdin shell", async () => {
    expect(await stdin("echo x | fish script.fish")).toEqual([]);
  });
});

describe("time -- command", () => {
  test("time -- bash -c unwraps", async () => {
    expect((await sees("time -- bash -c 'rm -rf /tmp/x'")).rm).toBe(true);
  });
  test("time -p -- rm", async () => {
    expect((await sees("time -p -- rm -rf /tmp/x")).rm).toBe(true);
  });
});

describe("trap runs its action as shell code", () => {
  test("trap 'rm -rf /tmp/x' EXIT", async () => {
    expect((await sees("trap 'rm -rf /tmp/x' EXIT")).rm).toBe(true);
    expect((await sees("trap -- 'rm -rf /tmp/x' EXIT INT")).rm).toBe(true);
    expect((await sees("bash -c 'trap \"rm -rf /tmp/x\" EXIT'")).rm).toBe(true);
  });
  test("a dynamic action is opaque", async () => {
    expect((await reach('trap "$A" EXIT')).marks.has("dynamic-script")).toBe(true);
  });
  test("trap -p and trap -l run nothing", async () => {
    expect((await reach("trap -p")).marks.size).toBe(0);
    expect((await reach("trap -l")).marks.size).toBe(0);
  });
});

describe("at and batch read a job script from stdin", () => {
  test("at now <<< script", async () => {
    const [s] = await stdin("at now <<< 'rm -rf /tmp/x'");
    expect(s?.shell).toBe("at");
    expect((await sees("at now <<< 'rm -rf /tmp/x'")).rm).toBe(true);
    expect((await sees("echo 'rm -rf /tmp/x' | batch")).rm).toBe(true);
  });
  test("at -f FILE and at -l read no stdin script", async () => {
    expect(await stdin("at -f job.sh now")).toEqual([]);
    expect(await stdin("echo x | at -l")).toEqual([]);
  });
});

describe("more command introducers", () => {
  for (const src of [
    "unbuffer rm -rf /tmp/x",
    "unbuffer -p rm -rf /tmp/x",
    "chronic rm -rf /tmp/x",
    "eatmydata rm -rf /tmp/x",
    "fakeroot rm -rf /tmp/x",
    "fakeroot -u rm -rf /tmp/x",
    "valgrind --tool=memcheck rm -rf /tmp/x",
  ]) {
    test(src, async () => {
      expect((await sees(src)).rm).toBe(true);
    });
  }
});
