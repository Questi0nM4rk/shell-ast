// Everything a consumer needs must come from the package entry: the value-flag
// table (read-only) and every AST node type. The type imports are checked by
// `tsc --noEmit`; a node type missing from the entry fails the typecheck.

import { describe, expect, test } from "bun:test";
import {
  type BinaryCmd,
  type Command,
  findCalls,
  GLOBAL_VALUE_FLAGS,
  type LitNode,
  type NodePos,
  type ParamExp,
  parse,
} from "../src/index.js";

describe("GLOBAL_VALUE_FLAGS", () => {
  test("is exported with the built-in tools", () => {
    expect(GLOBAL_VALUE_FLAGS["git"]?.has("-C")).toBe(true);
    expect(GLOBAL_VALUE_FLAGS["terraform"]?.has("-chdir")).toBe(true);
  });
});

describe("AST node types from the entry", () => {
  test("Lit, BinaryCmd, ParamExp and Command narrow a real parse", async () => {
    const ast = await parse("a && echo $X");
    const cmd: Command | null | undefined = ast.stmts[0]?.cmd;
    const bin = cmd as BinaryCmd;
    expect(bin.type).toBe("BinaryCmd");
    const pos: NodePos = bin.pos;
    expect(pos.line).toBe(1);
    const lit: LitNode | undefined = findCalls(ast)[0]?.args[0]?.parts[0] as LitNode;
    expect(lit.value).toBe("a");
    const pe = findCalls(ast)[1]?.args[1]?.parts[0] as ParamExp;
    expect(pe.type).toBe("ParamExp");
  });
});
