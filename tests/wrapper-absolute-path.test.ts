// A wrapper called by path (`/usr/bin/sudo`, `./env`) must unwrap exactly
// like the bare name: registry lookup is by basename. Each case compares the
// path form against the bare form through all four entry points.

import { describe, expect, test } from "bun:test";
import {
  findCalls,
  parse,
  unwrapCall,
  unwrapCallParsed,
  unwrapDeep,
  unwrapDeepParsed,
} from "../src/index.js";

const CASES: readonly (readonly [name: string, tail: string])[] = [
  ["sudo", "rm -rf /"],
  ["doas", "rm -rf /"],
  ["run0", "rm -rf /"],
  ["pkexec", "rm -rf /"],
  ["gosu", "root rm -rf /"],
  ["runuser", "-u root -- rm -rf /"],
  ["setpriv", "--reuid=0 rm -rf /"],
  ["su", "-c 'rm -rf /'"],
  ["sh", "-c 'rm -rf /'"],
  ["bash", "-c 'rm -rf /'"],
  ["zsh", "-c 'rm -rf /'"],
  ["dash", "-c 'rm -rf /'"],
  ["ash", "-c 'rm -rf /'"],
  ["ksh", "-c 'rm -rf /'"],
  ["mksh", "-c 'rm -rf /'"],
  ["eval", "'rm -rf /'"],
  ["exec", "rm -rf /"],
  ["env", "rm -rf /"],
  ["timeout", "5 rm -rf /"],
  ["nice", "rm -rf /"],
  ["nohup", "rm -rf /"],
  ["xargs", "rm"],
  ["command", "rm -rf /"],
];

async function firstCall(src: string) {
  const call = findCalls(await parse(src))[0];
  if (!call) throw new Error(`no call in: ${src}`);
  return call;
}

/** Shape of every layer, ignoring the wrapper's own literal spelling. */
function shape(chain: readonly { kind: string; cmd?: unknown; script?: unknown }[]) {
  return chain.map((u) => [u.kind, u.cmd, u.script]);
}

describe("wrappers called by path unwrap like the bare name", () => {
  for (const [name, tail] of CASES) {
    for (const prefix of [`/usr/bin/${name}`, `./${name}`]) {
      test(`${prefix} ${tail}`, async () => {
        const bare = await firstCall(`${name} ${tail}`);
        const path = await firstCall(`${prefix} ${tail}`);

        const want = unwrapCall(bare);
        const got = unwrapCall(path);
        expect(want?.kind).not.toBe("plain");
        expect(got?.kind).toBe(want?.kind ?? "");
        expect(got && shape([got])).toEqual(want && shape([want]));

        const wantAsync = await unwrapCallParsed(bare, parse);
        const gotAsync = await unwrapCallParsed(path, parse);
        expect(gotAsync?.kind).toBe(wantAsync?.kind ?? "");

        expect(shape(unwrapDeep(path))).toEqual(shape(unwrapDeep(bare)));
        expect(shape(await unwrapDeepParsed(path, parse))).toEqual(
          shape(await unwrapDeepParsed(bare, parse))
        );
      });
    }
  }

  test("sudo-prefixed shape: sudo /usr/bin/env rm and /usr/bin/sudo /usr/bin/env rm", async () => {
    const bare = await firstCall("sudo env rm -rf /");
    for (const src of [
      "sudo /usr/bin/env rm -rf /",
      "/usr/bin/sudo env rm -rf /",
      "/usr/bin/sudo /usr/bin/env rm -rf /",
    ]) {
      const call = await firstCall(src);
      const last = (c: typeof call) =>
        unwrapDeep(c).map((u) => `${u.kind}:${String(u.cmd).split("/").pop()}`);
      expect(last(call)).toEqual(last(bare));
    }
  });

  test("the inner command of /usr/bin/sudo rm is rm", async () => {
    const u = unwrapCall(await firstCall("/usr/bin/sudo rm -rf /"));
    expect(u?.kind).toBe("wrapped");
    if (u?.kind === "wrapped") expect(u.cmd).toBe("rm");
  });
});
