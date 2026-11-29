// xargs and env -S as wrappers, and find -exec/-execdir/-ok/-okdir exposed
// through findExecCalls. All strings are parsed, never run.

import { describe, expect, test } from "bun:test";
import {
  type CallExprNode,
  type FindExecClause,
  findCalls,
  findExecCalls,
  isShellInterpreter,
  parse,
  resolveFlags,
  unwrapCall,
  unwrapDeep,
  unwrapDeepParsed,
} from "../src/index.js";
import { testCmd } from "./_assertions.js";

async function calls(src: string): Promise<CallExprNode[]> {
  return findCalls(await parse(src));
}

async function first(src: string): Promise<CallExprNode> {
  const [c] = await calls(src);
  if (!c) throw new Error(`no call in: ${src}`);
  return c;
}

describe("xargs wraps the command it runs", () => {
  testCmd("xargs rm -rf", { wrapper: "xargs", cmd: "rm" });
  testCmd("xargs -0 -I{} rm {}", { wrapper: "xargs", cmd: "rm" });
  testCmd("xargs -I {} -n 1 rm -rf {}", { wrapper: "xargs", cmd: "rm" });
  testCmd("xargs -n 5 -P 4 -d '\\n' -E EOF -s 100 -L 2 -a list rm", {
    wrapper: "xargs",
    cmd: "rm",
  });
  testCmd("xargs --max-args 5 --max-procs=4 --delimiter , rm", {
    wrapper: "xargs",
    cmd: "rm",
  });
  testCmd("xargs -n1 -P4 -r -t -p rm", { wrapper: "xargs", cmd: "rm" });
  testCmd("xargs -- rm -rf", { wrapper: "xargs", cmd: "rm" });
  testCmd("xargs $CMD", {
    kind: "wrapped-opaque",
    wrapper: "xargs",
    reason: "dynamic-command",
  });
  // No command: xargs runs echo, which cannot do harm; stays plain.
  testCmd("xargs", { kind: "plain", cmd: "xargs" });
  testCmd("xargs -0 -n1", { kind: "plain", cmd: "xargs" });
  // Asymmetric variant: with a wrapper prefix.
  testCmd("sudo xargs rm", { wrapper: "sudo", cmd: "xargs" });

  test("the inner call keeps its own flags and args", async () => {
    const u = unwrapCall(await first("xargs -I {} -n 1 rm -rf {}"));
    if (u?.kind !== "wrapped") throw new Error("not wrapped");
    expect(u.cmd).toBe("rm");
    expect(u.flags).toEqual(["-r", "-f"]);
    expect(u.args).toEqual(["{}"]);
  });

  test("find . | xargs -0 -I{} rm {} reaches rm through unwrapDeep", async () => {
    const [, xargs] = await calls("find . -print0 | xargs -0 -I{} rm {}");
    if (!xargs) throw new Error("no xargs");
    const chain = unwrapDeep(xargs);
    expect(chain.map((u) => (u.kind === "wrapped" ? u.cmd : u.kind))).toEqual(["rm"]);
  });

  test("sudo xargs rm -rf unwraps two layers", async () => {
    const chain = unwrapDeep(await first("sudo xargs rm -rf"));
    expect(
      chain.map((u) => (u.kind === "wrapped" ? `${u.wrapper}>${u.cmd}` : u.kind))
    ).toEqual(["sudo>xargs", "xargs>rm"]);
  });
});

describe("env -S / --split-string", () => {
  testCmd(`env -S "rm -rf /"`, { wrapper: "env", script: "env 'rm' '-rf' '/'" });
  testCmd(`env -S'rm -rf /'`, { wrapper: "env", script: "env 'rm' '-rf' '/'" });
  testCmd(`env --split-string "rm -rf /"`, {
    wrapper: "env",
    script: "env 'rm' '-rf' '/'",
  });
  testCmd(`env --split-string='rm -rf /'`, {
    wrapper: "env",
    script: "env 'rm' '-rf' '/'",
  });
  testCmd(`env -iS "FOO=1 rm /"`, {
    wrapper: "env",
    script: "env -i 'FOO=1' 'rm' '/'",
  });
  testCmd(`env -S "$CMD"`, {
    kind: "wrapped-opaque",
    wrapper: "env",
    reason: "dynamic-script",
  });
  testCmd("env -S", {
    kind: "wrapped-opaque",
    wrapper: "env",
    reason: "missing-script",
  });
  testCmd(`sudo env -S "rm -rf /"`, { wrapper: "sudo", cmd: "env" });

  test("the words after STR are appended to the argv, each quoted", async () => {
    const u = unwrapCall(await first(`env -S "rm -rf" /tmp`));
    if (u?.kind !== "wrapped-script") throw new Error("not a script");
    expect([u.script, u.args]).toEqual(["env 'rm' '-rf' '/tmp'", []]);
  });

  test("unwrapDeepParsed reaches the command inside the string", async () => {
    const chain = await unwrapDeepParsed(
      await first(`sudo env -S "FOO=1 rm -rf /"`),
      parse
    );
    const script = chain.find((u) => u.kind === "wrapped-script");
    expect(script?.kind === "wrapped-script" && script.innerAst !== undefined).toBe(
      true
    );
    // sudo > env (script), then the parsed `env FOO=1 rm -rf /` call
    expect(chain.map((u) => u.kind)).toEqual(["wrapped", "wrapped-script", "wrapped"]);
    expect(chain[2]?.kind === "wrapped" && chain[2].cmd).toBe("rm");
  });

  test("env stays out of isShellInterpreter", () => {
    expect(isShellInterpreter("env")).toBe(false);
  });
});

describe("findExecCalls", () => {
  async function clauses(src: string): Promise<FindExecClause[]> {
    return findExecCalls(await first(src));
  }
  const cmdOf = (c: FindExecClause | undefined) =>
    c ? resolveFlags(c.call)?.cmd : undefined;
  const argsOf = (c: FindExecClause | undefined) =>
    c ? resolveFlags(c.call)?.args : undefined;

  test("-exec terminated by a backslash-semicolon", async () => {
    const cl = await clauses(String.raw`find . -name '*.log' -exec rm -rf {} \;`);
    expect(cl.length).toBe(1);
    expect(cl[0]?.primary).toBe("-exec");
    expect(cl[0]?.terminator).toBe(";");
    expect(cmdOf(cl[0])).toBe("rm");
    expect(argsOf(cl[0])).toEqual(["{}"]);
  });

  test("-exec terminated by + after {}", async () => {
    const cl = await clauses("find . -exec rm {} +");
    expect(cl[0]?.terminator).toBe("+");
    expect(cmdOf(cl[0])).toBe("rm");
  });

  test("a + that does not follow {} is an argument", async () => {
    const cl = await clauses(String.raw`find . -exec chmod +x {} \;`);
    expect(cl[0]?.terminator).toBe(";");
    expect(argsOf(cl[0])).toEqual(["+x", "{}"]);
  });

  test("-execdir, -ok, -okdir and several clauses in order", async () => {
    const cl = await clauses(
      String.raw`find . -execdir rm {} \; -ok mv {} /x \; -okdir chmod 777 {} + -exec cat {} ';'`
    );
    expect(cl.map((c) => c.primary)).toEqual(["-execdir", "-ok", "-okdir", "-exec"]);
    expect(cl.map(cmdOf)).toEqual(["rm", "mv", "chmod", "cat"]);
    expect(cl.map((c) => c.terminator)).toEqual([";", ";", "+", ";"]);
  });

  test("unterminated clause reports a null terminator", async () => {
    const cl = await clauses("find . -exec rm {}");
    expect(cl[0]?.terminator).toBe(null);
    expect(cmdOf(cl[0])).toBe("rm");
  });

  test("a dynamic inner command is reported; its call does not resolve", async () => {
    const cl = await clauses(String.raw`find . -exec $CMD {} \;`);
    expect(cl.length).toBe(1);
    expect(cl[0] && resolveFlags(cl[0].call)).toBe(null);
  });

  test("inner wrappers are reachable with unwrapDeep", async () => {
    const cl = await clauses(String.raw`find . -exec sudo rm -rf {} \;`);
    const chain = unwrapDeep((cl[0] as FindExecClause).call);
    expect(chain.map((u) => (u.kind === "wrapped" ? u.cmd : u.kind))).toEqual(["rm"]);
  });

  test("sudo find / -exec rm {} \\; through the unwrapped call", async () => {
    const c = await first(String.raw`sudo find / -exec rm {} \;`);
    const u = unwrapCall(c);
    if (!u) throw new Error("null");
    const cl = findExecCalls(u);
    expect(cl.length).toBe(1);
    expect(cmdOf(cl[0])).toBe("rm");
    // the raw sudo call is not find: unwrap first
    expect(findExecCalls(c)).toEqual([]);
  });

  test("the last unwrapDeep layer works for chains", async () => {
    const chain = unwrapDeep(
      await first(String.raw`sudo env FOO=1 find / -exec rm {} \;`)
    );
    const last = chain[chain.length - 1];
    if (!last) throw new Error("empty chain");
    expect(findExecCalls(last).map(cmdOf)).toEqual(["rm"]);
  });

  test("a call that is not find has no clauses", async () => {
    expect(await clauses(String.raw`echo -exec rm {} \;`)).toEqual([]);
    expect(await clauses("find . -name x")).toEqual([]);
  });
});
