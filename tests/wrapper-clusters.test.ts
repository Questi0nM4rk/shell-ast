// Short-flag clusters and attached values on wrappers: the script or the
// inner command must stay reachable whatever way the flags are glued.

import { describe, expect, test } from "bun:test";
import { findCalls, parse, unwrapDeepParsed } from "../src/index.js";
import { testCmd } from "./_assertions.js";

describe("script flag inside a short cluster", () => {
  testCmd(`bash -lc "rm -rf /"`, { wrapper: "bash", script: "rm -rf /" });
  testCmd(`bash -ec "rm -rf /"`, { wrapper: "bash", script: "rm -rf /" });
  testCmd(`bash -xc "rm -rf /"`, { wrapper: "bash", script: "rm -rf /" });
  testCmd(`sh -xc "rm -rf /"`, { wrapper: "sh", script: "rm -rf /" });
  testCmd(`su -lc "rm -rf /"`, { wrapper: "su", script: "rm -rf /" });
  testCmd(`bash -ce "rm -rf /"`, { wrapper: "bash", script: "rm -rf /" });
  testCmd("bash -lc", { wrapper: "bash", reason: "missing-script" });
  testCmd("bash -lc $S", { wrapper: "bash", reason: "dynamic-script" });
});

describe("script glued to -c in one word", () => {
  testCmd(`sh -c"rm -rf /"`, { wrapper: "sh", script: "rm -rf /" });
  testCmd(`su -c"rm -rf /"`, { wrapper: "su", script: "rm -rf /" });
  testCmd(`su -crm`, { wrapper: "su", script: "rm" });
});

describe("cluster ending in a value flag", () => {
  testCmd("sudo -Eu root rm -rf /", { wrapper: "sudo", cmd: "rm" });
  // -i runs the words through a login shell, so they are a script, not a command.
  testCmd("sudo -iu root rm -rf /", { wrapper: "sudo", script: "rm -rf /" });
  testCmd("sudo -uroot rm -rf /", { wrapper: "sudo", cmd: "rm" });
  testCmd("doas -nu root rm -rf /", { wrapper: "doas", cmd: "rm" });
  testCmd("env -iC /tmp rm -rf /", { wrapper: "env", cmd: "rm" });
  testCmd("xargs -0n 1 rm -rf", { wrapper: "xargs", cmd: "rm" });
  testCmd("xargs -rn 1 rm -rf", { wrapper: "xargs", cmd: "rm" });
  testCmd("xargs -ireplace rm -rf", { wrapper: "xargs", cmd: "rm" });
  testCmd("timeout -vk 1 5 rm -rf /", { wrapper: "timeout", cmd: "rm" });
});

describe("exec -a and builtin", () => {
  testCmd("exec -a foo rm -rf /", { wrapper: "exec", cmd: "rm" });
  testCmd("exec -afoo rm -rf /", { wrapper: "exec", cmd: "rm" });
  testCmd("builtin exec rm -rf /", { wrapper: "builtin", cmd: "exec" });
  test("builtin eval reaches the script", async () => {
    const call = findCalls(await parse(`builtin eval "rm -rf /"`))[0]!;
    const chain = await unwrapDeepParsed(call);
    expect(chain.map((u) => u.kind)).toEqual(["wrapped", "wrapped-script"]);
  });
});
