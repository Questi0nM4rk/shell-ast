// Value-taking flags for helm, pnpm, bun, pip, uv, yarn (classic), az, glab,
// kustomize and ansible-playbook. Every flag below was read from the tool's
// own documentation (fetched through Context7, which indexes these pages):
//
//   helm     https://helm.sh/docs/helm/helm/ (Options inherited from parent commands)
//   pnpm     https://pnpm.io/pnpm-cli (-C, --dir) and https://pnpm.io/filtering (--filter, --filter-prod, --test-pattern)
//   bun      https://bun.sh/docs/runtime.md (--cwd, --config/-c, --env-file)
//   pip      https://pip.pypa.io/en/stable/cli/pip (General Options) and /topics/python-option (--python)
//   uv       https://docs.astral.sh/uv/reference/cli (--cache-dir, --config-file, --color, --directory, --project)
//   yarn     https://github.com/yarnpkg/website (classic docs: cli/index.md --cwd, cli/cache.md --cache-folder, cli/install.md --modules-folder)
//   az       https://learn.microsoft.com/en-us/cli/azure/get-started-with-azure-cli (global arguments)
//   glab     https://docs.gitlab.com/cli/mr (-R, --repo) and /cli/authentication (--hostname)
//   kustomize https://github.com/kubernetes-sigs/kustomize site FAQ + examples/chart.md (--load-restrictor, --helm-command)
//   ansible-playbook https://docs.ansible.com/projects/ansible/latest/cli/ansible-playbook.html (usage synopsis)
//
// Each row puts the flag before a subcommand: if the table misses the flag its
// value leaks into args[0] and the subcommand slides to args[1].

import { describe, expect, test } from "bun:test";
import { findCalls, parse, resolveFlags } from "../src/index.js";

// [source, expected flagValues, expected positional args]
const ROWS: [string, Record<string, string[]>, string[]][] = [
  [
    "helm --kube-context prod -n web --kubeconfig /k install x y",
    { "--kube-context": ["prod"], "-n": ["web"], "--kubeconfig": ["/k"] },
    ["install", "x", "y"],
  ],
  [
    "helm --kube-token T --kube-apiserver https://h --burst-limit 50 list",
    {
      "--kube-token": ["T"],
      "--kube-apiserver": ["https://h"],
      "--burst-limit": ["50"],
    },
    ["list"],
  ],
  [
    "helm --registry-config /r --repository-config /c --qps 5 repo add",
    { "--registry-config": ["/r"], "--repository-config": ["/c"], "--qps": ["5"] },
    ["repo", "add"],
  ],
  [
    "pnpm -C /app --filter web add left-pad",
    { "-C": ["/app"], "--filter": ["web"] },
    ["add", "left-pad"],
  ],
  [
    "pnpm --dir /app --filter-prod web run build",
    { "--dir": ["/app"], "--filter-prod": ["web"] },
    ["run", "build"],
  ],
  [
    "bun --cwd /app --env-file .env run dev",
    { "--cwd": ["/app"], "--env-file": [".env"] },
    ["run", "dev"],
  ],
  ["bun -c bunfig.toml install", { "-c": ["bunfig.toml"] }, ["install"]],
  [
    "pip --python .venv --cache-dir /c install x",
    { "--python": [".venv"], "--cache-dir": ["/c"] },
    ["install", "x"],
  ],
  [
    "pip --proxy http://p --retries 3 --timeout 9 download x",
    { "--proxy": ["http://p"], "--retries": ["3"], "--timeout": ["9"] },
    ["download", "x"],
  ],
  [
    "uv --directory /app --project p run x",
    { "--directory": ["/app"], "--project": ["p"] },
    ["run", "x"],
  ],
  [
    "uv --cache-dir /c --config-file u.toml --color never sync",
    { "--cache-dir": ["/c"], "--config-file": ["u.toml"], "--color": ["never"] },
    ["sync"],
  ],
  [
    "yarn --cwd /app --cache-folder /c add x",
    { "--cwd": ["/app"], "--cache-folder": ["/c"] },
    ["add", "x"],
  ],
  ["yarn --modules-folder /m install", { "--modules-folder": ["/m"] }, ["install"]],
  [
    "az --subscription S -o table --query q group delete",
    { "--subscription": ["S"], "-o": ["table"], "--query": ["q"] },
    ["group", "delete"],
  ],
  ["az --output json vm list", { "--output": ["json"] }, ["vm", "list"]],
  ["glab -R grp/proj mr list", { "-R": ["grp/proj"] }, ["mr", "list"]],
  [
    "glab --repo grp/proj --hostname h.example issue list",
    { "--repo": ["grp/proj"], "--hostname": ["h.example"] },
    ["issue", "list"],
  ],
  [
    "kustomize --load-restrictor LoadRestrictionsNone --helm-command h build d",
    { "--load-restrictor": ["LoadRestrictionsNone"], "--helm-command": ["h"] },
    ["build", "d"],
  ],
  [
    "ansible-playbook -i inv -e v=1 -u root -l web --private-key k site.yml",
    {
      "-i": ["inv"],
      "-e": ["v=1"],
      "-u": ["root"],
      "-l": ["web"],
      "--private-key": ["k"],
    },
    ["site.yml"],
  ],
  [
    "ansible-playbook --extra-vars v=1 --become-user r -t x --skip-tags y -f 5 --vault-id v site.yml",
    {
      "--extra-vars": ["v=1"],
      "--become-user": ["r"],
      "-t": ["x"],
      "--skip-tags": ["y"],
      "-f": ["5"],
      "--vault-id": ["v"],
    },
    ["site.yml"],
  ],
];

describe("value flags of helm, pnpm, bun, pip, uv, yarn, az, glab, kustomize, ansible-playbook", () => {
  for (const [src, flagValues, args] of ROWS) {
    test(src, async () => {
      const [call] = findCalls(await parse(src));
      if (!call) throw new Error(`no call in: ${src}`);
      const r = resolveFlags(call);
      expect(r?.flagValues).toEqual(flagValues);
      expect(r?.args).toEqual(args);
    });
  }

  test("a glued value works for a new tool too: az -otable", async () => {
    const [call] = findCalls(await parse("az -otable vm list"));
    if (!call) throw new Error("no call");
    const r = resolveFlags(call);
    expect(r?.flagValues).toEqual({ "-o": ["table"] });
    expect(r?.args).toEqual(["vm", "list"]);
  });
});
