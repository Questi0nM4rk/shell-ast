import { describe, expect, test } from "bun:test";
import type { ShellFile } from "../src/index.js";
import {
  DYNAMIC,
  findAliasUses,
  findCalls,
  findStdinScriptsParsed,
  parse,
  resolveFlags,
  unwrapDeepParsed,
} from "../src/index.js";

/** The command names `src` reaches (through wrappers, scripts, stdin scripts and
 *  aliases) and the markers that say "cannot see inside". */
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
    for (const a of findAliasUses(ast)) {
      if (a.script === DYNAMIC) marks.add("alias-dynamic");
      else await visit(await parse(a.script));
    }
  };
  await visit(await parse(src));
  return { rm: cmds.has("rm"), marked: marks.size > 0 };
}

describe("a line continuation between $ and (", () => {
  const body = "rm -rf /tmp/x; echo $\\\n(true)";
  for (const src of [
    `bash -c '${body}'`,
    `sh -c '${body}'`,
    `echo '${body}' | bash`,
    `bash <<< '${body}'`,
    `eval '${body}'`,
  ]) {
    test(JSON.stringify(src), async () => {
      expect((await sees(src)).rm).toBe(true);
    });
  }
  test("parses, with the same line count", async () => {
    const ast = await parse("echo $\\\n(true)");
    expect(findCalls(ast).map((c) => resolveFlags(c)?.cmd)).toEqual(["echo", "true"]);
  });
  test("a real syntax error still throws", async () => {
    await expect(parse("echo $\\\n(true")).rejects.toThrow();
  });
});

describe("stdin passed on through a -c shell, env -S or exec", () => {
  for (const src of [
    "bash -c 'sh' <<< 'rm -rf /x'",
    "echo 'rm -rf /x' | bash -c 'sh'",
    "echo 'rm -rf /x' | timeout 5 bash -c 'sh'",
    "echo 'rm -rf /x' | sudo bash -c 'sh'",
    "bash -c 'exec sh' <<< 'rm -rf /x'",
    "sh -c 'exec bash' <<< 'rm -rf /x'",
    "bash -c 'sh -s' <<< 'rm -rf /x'",
    "echo 'rm -rf /x' | env -S 'sh -s'",
    "echo 'rm -rf /x' | env -S 'bash -s'",
    "echo 'rm -rf /x' | env -S sh",
    "bash -c 'bash -c sh' <<< 'rm -rf /x'",
  ]) {
    test(src, async () => {
      const found = await findStdinScriptsParsed(await parse(src), parse);
      const hit = found.find(
        (s) => s.script !== DYNAMIC && s.script.trim() === "rm -rf /x"
      );
      expect(hit).toBeDefined();
      expect(hit?.innerAst).toBeDefined();
      expect((await sees(src)).rm).toBe(true);
    });
  }
  test("a -c shell that never reads stdin reports nothing", async () => {
    expect(
      await findStdinScriptsParsed(await parse("echo x | bash -c 'echo hi'"), parse)
    ).toEqual([]);
  });
  test("a -c script whose later statement may eat the feed is DYNAMIC", async () => {
    const found = await findStdinScriptsParsed(
      await parse("bash -c 'read a; sh' <<< 'rm -rf /x'"),
      parse
    );
    expect(found.map((s) => s.script)).toEqual([DYNAMIC]);
  });
});

describe("an alias used by a later statement", () => {
  test("is reported with its body", async () => {
    const uses = findAliasUses(
      await parse("shopt -s expand_aliases\nalias r='rm -rf'\nr /tmp/x")
    );
    expect(uses.map((u) => [u.name, u.script])).toEqual([["r", "rm -rf"]]);
  });
  test("reaches rm", async () => {
    expect((await sees("shopt -s expand_aliases\nalias r='rm -rf'\nr /tmp/x")).rm).toBe(
      true
    );
  });
  test("a dynamic body is DYNAMIC", async () => {
    expect((await sees("alias r=$X\nr /tmp/x")).marked).toBe(true);
  });
  test("a call before the definition, or on its line, is not an alias use", async () => {
    expect(findAliasUses(await parse("r /x\nalias r='rm'"))).toEqual([]);
    expect(findAliasUses(await parse("alias r='rm'; r /x"))).toEqual([]);
  });
  test("unalias ends it", async () => {
    expect(findAliasUses(await parse("alias r='rm'\nunalias r\nr /x"))).toEqual([]);
  });
});

describe("package runners and remote runners reach the inner command", () => {
  for (const src of [
    "npx rm -rf /tmp/x",
    "npx --yes rm -rf /tmp/x",
    "npx -p pkg rm -rf /tmp/x",
    "npx -c 'rm -rf /tmp/x'",
    "bunx rm -rf /tmp/x",
    "npm exec -- rm -rf /tmp/x",
    "npm exec rm -rf /tmp/x",
    "npm x -- rm -rf /tmp/x",
    "pnpm exec rm -rf /tmp/x",
    "pnpm dlx rm -rf /tmp/x",
    "pnpm -C /tmp exec rm -rf /tmp/x",
    "yarn exec rm -rf /tmp/x",
    "yarn dlx rm -rf /tmp/x",
    "ssh host rm -rf /tmp/x",
    "ssh -- host 'rm -rf /tmp/x'",
    "ssh -p 22 -i key host rm -rf /tmp/x",
    "ssh -o ProxyCommand='rm -rf /tmp/x' host",
    "ssh -oProxyCommand='rm -rf /tmp/x' host",
    "ssh -o 'LocalCommand rm -rf /tmp/x' host",
    "echo x | parallel 'rm -rf /tmp/x'",
    "parallel -j1 'rm -rf {}' ::: /tmp/x",
    "parallel rm -rf ::: /tmp/x",
  ]) {
    test(src, async () => {
      const r = await sees(src);
      expect(r.rm || r.marked).toBe(true);
    });
  }
  for (const src of [
    "npx rm -rf /tmp/x",
    "bunx rm -rf /tmp/x",
    "npm exec -- rm -rf /tmp/x",
    "pnpm exec rm -rf /tmp/x",
    "pnpm dlx rm -rf /tmp/x",
    "yarn exec rm -rf /tmp/x",
    "parallel rm -rf ::: /tmp/x",
  ]) {
    test(`${src} reaches rm itself`, async () => {
      expect((await sees(src)).rm).toBe(true);
    });
  }
  test("a package manager without exec stays plain", async () => {
    for (const src of ["npm install left-pad", "pnpm add rm", "yarn add rm", "npx"]) {
      const call = findCalls(await parse(src))[0];
      if (!call) throw new Error("no call");
      const chain = await unwrapDeepParsed(call, parse);
      expect(chain.map((u) => u.kind)).toEqual(["plain"]);
    }
  });
  test("ssh with no remote command stays plain", async () => {
    const call = findCalls(await parse("ssh -p 22 host"))[0];
    if (!call) throw new Error("no call");
    expect((await unwrapDeepParsed(call, parse)).map((u) => u.kind)).toEqual(["plain"]);
  });
  test("ssh -o with an ordinary option stays a plain ssh", async () => {
    const call = findCalls(await parse("ssh -o StrictHostKeyChecking=no host"))[0];
    if (!call) throw new Error("no call");
    expect((await unwrapDeepParsed(call, parse)).map((u) => u.kind)).toEqual(["plain"]);
  });
});

describe("an interpreter with an inline program is opaque", () => {
  for (const src of [
    `python -c 'import os;os.system("rm -rf /tmp/x")'`,
    `python3 -c 'print(1)'`,
    `perl -e 'system("rm -rf /tmp/x")'`,
    `perl -E 'say 1'`,
    `perl -lne 'print'`,
    `node -e 'require("child_process").execSync("rm -rf /tmp/x")'`,
    `node --eval 'x'`,
    `ruby -e 'system("rm -rf /tmp/x")'`,
    `awk 'BEGIN{system("rm -rf /tmp/x")}'`,
    `awk '{print $1 | "sh"}' f`,
    `gawk 'BEGIN{system("x")}'`,
  ]) {
    test(src, async () => {
      expect((await sees(src)).marked).toBe(true);
    });
  }
  for (const src of [
    "python script.py",
    "python3 -m http.server",
    "perl script.pl",
    "node app.js",
    "ruby app.rb",
    "awk '{print $1}' f",
    "awk -F'|' '{print $2}' f",
  ]) {
    test(`${src} is not marked`, async () => {
      expect((await sees(src)).marked).toBe(false);
    });
  }
});
