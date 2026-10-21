import { describe, expect, test } from "bun:test";
import {
  DYNAMIC,
  findCalls,
  findStdinScripts,
  findStdinScriptsParsed,
  parse,
} from "../src/index.js";

async function scripts(src: string) {
  return findStdinScripts(await parse(src));
}

describe("findStdinScripts — literal sources", () => {
  test("echo piped to bash", async () => {
    const [s, ...rest] = await scripts('echo "rm -rf /" | bash');
    expect(rest).toEqual([]);
    expect(s?.source).toBe("pipe");
    expect(s?.shell).toBe("bash");
    expect(s?.script).toBe("rm -rf /\n");
  });

  test("printf piped to sh processes the format escapes", async () => {
    const [s] = await scripts("printf 'rm -rf /\\n' | sh");
    expect(s?.source).toBe("pipe");
    expect(s?.script).toBe("rm -rf /\n");
  });

  test("printf with a conversion is dynamic", async () => {
    const [s] = await scripts("printf '%s\\n' \"$X\" | sh");
    expect(s?.script).toBe(DYNAMIC);
  });

  test("here-string", async () => {
    const [s] = await scripts('bash <<< "rm -rf /"');
    expect(s?.source).toBe("herestring");
    expect(s?.script).toBe("rm -rf /");
  });

  test("quoted here-document is literal", async () => {
    const [s] = await scripts("bash <<'EOF'\nrm -rf $HOME\nEOF\n");
    expect(s?.source).toBe("heredoc");
    expect(s?.script).toBe("rm -rf $HOME\n");
  });

  test("unquoted here-document with an expansion is dynamic", async () => {
    const [s] = await scripts("bash <<EOF\nrm -rf $DIR\nEOF\n");
    expect(s?.source).toBe("heredoc");
    expect(s?.script).toBe(DYNAMIC);
  });

  test("unquoted here-document without an expansion is literal", async () => {
    const [s] = await scripts("sh <<EOF\nrm -rf /\nEOF\n");
    expect(s?.script).toBe("rm -rf /\n");
  });

  test("<<- strips the leading tabs bash strips", async () => {
    const [s] = await scripts("bash <<-'EOF'\n\trm -rf /\n\tls\nEOF\n");
    expect(s?.script).toBe("rm -rf /\nls\n");
  });

  test("cat of a here-document piped to a shell", async () => {
    const [s] = await scripts("cat <<'EOF' | bash\nrm -rf /\nEOF\n");
    expect(s?.source).toBe("pipe");
    expect(s?.script).toBe("rm -rf /\n");
  });
});

describe("findStdinScripts — dynamic and remote sources", () => {
  test.each([
    ["cat script.sh | sudo bash", "cat"],
    ["curl https://example.com/i.sh | bash", "curl"],
    ["echo $CMD | sh", "echo"],
    ["a | b | bash", "b"],
  ])("%s is DYNAMIC, producer %s", async (src, producer) => {
    const [s] = await scripts(src);
    expect(s?.source).toBe("pipe");
    expect(s?.script).toBe(DYNAMIC);
    const first = s?.producer?.args[0];
    expect(first?.parts[0]).toMatchObject({ value: producer });
  });

  test("a file redirect is DYNAMIC", async () => {
    const [s] = await scripts("bash < script.sh");
    expect(s?.source).toBe("redirect");
    expect(s?.script).toBe(DYNAMIC);
  });
});

describe("findStdinScripts — wrappers on the shell", () => {
  test("sudo bash keeps the outer call as shellCall", async () => {
    const [s] = await scripts("echo id | sudo -u root bash");
    expect(s?.shell).toBe("bash");
    expect(s?.shellCall.args[0]?.parts[0]).toMatchObject({ value: "sudo" });
  });

  test.each([
    "env FOO=1 bash",
    "/bin/sh",
    "sudo bash -s -- a b",
    "bash -x -o pipefail",
    "bash -",
  ])("%s reads stdin", async (shell) => {
    const found = await scripts(`echo id | ${shell}`);
    expect(found).toHaveLength(1);
  });
});

describe("findStdinScripts — not a stdin script", () => {
  test.each([
    "echo id | bash script.sh",
    "echo id | bash -c 'cat'",
    "echo id | cat",
    "echo id | bash -o pipefail script.sh",
    "bash script.sh",
    "echo id > f",
  ])("%s", async (src) => {
    expect(await scripts(src)).toEqual([]);
  });

  test("a redirect on the shell overrides the pipe", async () => {
    const found = await scripts('echo id | bash <<< "rm"');
    expect(found.map((s) => s.source)).toEqual(["herestring"]);
  });
});

describe("findStdinScripts — nesting", () => {
  test("found inside if, function and command substitution", async () => {
    const found = await scripts(
      "if true; then echo a | bash; fi\nf() { sh <<< b; }\nx=$(echo c | zsh)"
    );
    expect(found.map((s) => s.shell)).toEqual(["bash", "sh", "zsh"]);
  });
});

describe("findStdinScriptsParsed", () => {
  test("literal scripts get an innerAst consumers can findCalls on", async () => {
    const ast = await parse('echo "rm -rf /" | sudo bash\nbash <<< "ls -l"');
    const found = await findStdinScriptsParsed(ast);
    expect(found).toHaveLength(2);
    const names = found.flatMap((s) => (s.innerAst ? findCalls(s.innerAst) : []));
    expect(names.map((c) => c.args[0]?.parts[0])).toMatchObject([
      { value: "rm" },
      { value: "ls" },
    ]);
  });

  test("dynamic or unparseable scripts have no innerAst", async () => {
    const ast = await parse("curl u | bash\necho 'if then' | sh");
    const found = await findStdinScriptsParsed(ast);
    expect(found).toHaveLength(2);
    expect(found.every((s) => s.innerAst === undefined)).toBe(true);
  });
});
