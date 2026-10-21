// A value-taking flag glued to its value (`git -C/tmp`, `git -C$DIR`) must
// resolve like the spaced form, or the subcommand slides out of args[0] and
// security rules matching on it are silently bypassed.

import { describe, expect, test } from "bun:test";
import {
  DYNAMIC,
  findCalls,
  parse,
  resolveFlags,
  unwrapCall,
  unwrapDeep,
} from "../src/index.js";

async function firstCall(src: string) {
  const ast = await parse(src);
  const [c] = findCalls(ast);
  if (!c) throw new Error(`no CallExpr in: ${src}`);
  return c;
}

describe("glued short value flags", () => {
  test("git -C/tmp resolves to -C with value /tmp", async () => {
    const r = resolveFlags(await firstCall("git -C/tmp worktree add x"));
    expect(r?.flags).toEqual(["-C"]);
    expect(r?.flagValues).toEqual({ "-C": ["/tmp"] });
    expect(r?.args).toEqual(["worktree", "add", "x"]);
  });

  test("git -C$DIR gives a DYNAMIC value, subcommand stays args[0]", async () => {
    const r = resolveFlags(await firstCall("git -C$DIR worktree add x"));
    expect(r?.flags).toEqual(["-C"]);
    expect(r?.flagValues).toEqual({ "-C": [DYNAMIC] });
    expect(r?.args).toEqual(["worktree", "add", "x"]);
  });

  test('git -C"$X" and -C/tmp/$X are dynamic too', async () => {
    for (const src of [
      'git -C"$X" status',
      "git -C/tmp/$X status",
      'git "-C"$X status',
    ]) {
      const r = resolveFlags(await firstCall(src));
      expect(r?.flagValues).toEqual({ "-C": [DYNAMIC] });
      expect(r?.args).toEqual(["status"]);
    }
  });

  test("quoted static glued value folds", async () => {
    const r = resolveFlags(await firstCall("git -C'/a b' status"));
    expect(r?.flagValues).toEqual({ "-C": ["/a b"] });
    expect(r?.args).toEqual(["status"]);
  });

  test("other tools: make -j4, kubectl -nprod, xargs -n1", async () => {
    expect(resolveFlags(await firstCall("make -j4 build"))?.args).toEqual(["build"]);
    const k = resolveFlags(await firstCall("kubectl -nprod get pods"));
    expect(k?.flagValues).toEqual({ "-n": ["prod"] });
    expect(k?.args).toEqual(["get", "pods"]);
    expect(resolveFlags(await firstCall("xargs -n1 echo"))?.flagValues).toEqual({
      "-n": ["1"],
    });
  });

  test("a flag not in the tool's table is unchanged", async () => {
    const r = resolveFlags(await firstCall("frobnicate -C/tmp do-it"));
    expect(r?.flags).toEqual(["-C/tmp"]);
    expect(r?.args).toEqual(["do-it"]);
  });

  test("after -- a glued-looking token is positional", async () => {
    const r = resolveFlags(await firstCall("git -- -C/tmp"));
    expect(r?.args).toEqual(["-C/tmp"]);
    expect(r?.flagValues).toEqual({});
  });

  test("combined short flags still expand", async () => {
    const r = resolveFlags(await firstCall("tar -xzf a.tgz"));
    expect(r?.flags).toEqual(["-x", "-z", "-f"]);
  });
});

describe("--flag=$DYN long forms", () => {
  test("git --git-dir=$G status keeps the flag and a DYNAMIC value", async () => {
    const r = resolveFlags(await firstCall("git --git-dir=$G status"));
    expect(r?.flags).toEqual(["--git-dir"]);
    expect(r?.flagValues).toEqual({ "--git-dir": [DYNAMIC] });
    expect(r?.args).toEqual(["status"]);
  });

  test('--work-tree="$W" and --git-dir=/a/$X', async () => {
    const r = resolveFlags(await firstCall('git --work-tree="$W" --git-dir=/a/$X log'));
    expect(r?.flagValues).toEqual({
      "--work-tree": [DYNAMIC],
      "--git-dir": [DYNAMIC],
    });
    expect(r?.args).toEqual(["log"]);
  });

  test("terraform -chdir=$D plan", async () => {
    const r = resolveFlags(await firstCall("terraform -chdir=$D plan"));
    expect(r?.flagValues).toEqual({ "-chdir": [DYNAMIC] });
    expect(r?.args).toEqual(["plan"]);
  });

  test("static --git-dir=/x is unchanged", async () => {
    const r = resolveFlags(await firstCall("git --git-dir=/x status"));
    expect(r?.flags).toEqual(["--git-dir=/x"]);
    expect(r?.flagValues).toEqual({ "--git-dir": ["/x"] });
  });
});

describe("through wrappers", () => {
  test("sudo git -C/tmp worktree add", async () => {
    const u = unwrapCall(await firstCall("sudo git -C/tmp worktree add x"));
    if (u?.kind !== "wrapped") throw new Error("not wrapped");
    expect(u.cmd).toBe("git");
    expect(u.flagValues).toEqual({ "-C": ["/tmp"] });
    expect(u.args).toEqual(["worktree", "add", "x"]);
  });

  test("env X=1 git -C$D worktree add via unwrapDeep", async () => {
    const chain = unwrapDeep(await firstCall("env X=1 git -C$D worktree add x"));
    const last = chain[chain.length - 1];
    if (last?.kind !== "wrapped") throw new Error("not wrapped");
    expect(last.cmd).toBe("git");
    expect(last.flagValues).toEqual({ "-C": [DYNAMIC] });
    expect(last.args).toEqual(["worktree", "add", "x"]);
  });
});

describe("glued value flag with an empty quoted suffix", () => {
  test(`git -C"" status keeps status as the subcommand`, async () => {
    const call = await firstCall(`git -C"" status`);
    const r = resolveFlags(call);
    expect(r?.flags).toEqual(["-C"]);
    expect(r?.flagValues).toEqual({ "-C": [""] });
    expect(r?.args).toEqual(["status"]);
  });
});
