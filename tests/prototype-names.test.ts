import { describe, expect, test } from "bun:test";
import { findCalls, parse, resolveFlags, unwrapCall } from "../src/index.js";

describe("names that are Object.prototype members", () => {
  for (const src of [
    "toString x",
    "constructor x",
    "constructor -x",
    "/usr/bin/constructor x",
    "__proto__ x",
    "hasOwnProperty x",
  ]) {
    test(`${src} is a plain call`, async () => {
      const call = findCalls(await parse(src))[0]!;
      expect(resolveFlags(call)).not.toBeNull();
      expect(unwrapCall(call)?.kind).toBe("plain");
    });
  }
});
