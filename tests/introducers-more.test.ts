// More command introducers, each read from its own man page / official docs.
// All strings are parsed, never run.
//
//   setsid        https://man7.org/linux/man-pages/man1/setsid.1.html
//   stdbuf        https://www.gnu.org/software/coreutils/manual/html_node/stdbuf-invocation.html
//   ionice        https://man7.org/linux/man-pages/man1/ionice.1.html
//   flock         https://man7.org/linux/man-pages/man1/flock.1.html
//   chroot        https://www.gnu.org/software/coreutils/manual/html_node/chroot-invocation.html
//   watch         https://man7.org/linux/man-pages/man1/watch.1.html
//   strace        https://man7.org/linux/man-pages/man1/strace.1.html
//   ltrace        https://manpages.debian.org/bookworm/ltrace/ltrace.1.en.html
//   unshare       https://man7.org/linux/man-pages/man1/unshare.1.html
//   systemd-run   https://www.freedesktop.org/software/systemd/man/latest/systemd-run.html
//   sg            https://manpages.debian.org/bookworm/login/sg.1.en.html
//   nsenter       https://man7.org/linux/man-pages/man1/nsenter.1.html
//   chrt          https://man7.org/linux/man-pages/man1/chrt.1.html
//   taskset       https://man7.org/linux/man-pages/man1/taskset.1.html
//   time (binary) https://manpages.debian.org/bookworm/time/time.1.en.html
//   firejail      https://manpages.debian.org/bookworm/firejail/firejail.1.en.html
//   proxychains4  https://manpages.debian.org/bookworm/proxychains4/proxychains4.1.en.html
//   torsocks      https://manpages.debian.org/bookworm/torsocks/torsocks.1.en.html
//
// Skipped: caffeinate (macOS only).

import { describe, expect, test } from "bun:test";
import {
  type CallExprNode,
  findCalls,
  isShellInterpreter,
  parse,
  type UnwrappedCall,
  unwrapCall,
  unwrapDeep,
} from "../src/index.js";

async function first(src: string): Promise<CallExprNode> {
  const call = findCalls(await parse(src))[0];
  if (!call) throw new Error(`no call in: ${src}`);
  return call;
}

/** One line per layer: `wrapper>cmd`, `wrapper:script`, or the bare kind. */
function layers(chain: readonly UnwrappedCall[]): string[] {
  return chain.map((u) => {
    if (u.kind === "wrapped") return `${u.wrapper}>${u.cmd}`;
    if (u.kind === "wrapped-script") return `${u.wrapper}:${u.script}`;
    if (u.kind === "plain") return `plain:${u.cmd}`;
    return `${u.kind}:${u.wrapper}`;
  });
}

// [name as written, a tail that ends in `rm -rf /`]. The bare spelling of
// `time` is a shell keyword, so it is written `\time`; the others are plain.
const EXEC_CASES: readonly (readonly [name: string, tail: string])[] = [
  ["setsid", "--fork rm -rf /"],
  ["stdbuf", "-oL -i 0 --error=0 rm -rf /"],
  ["ionice", "-c 2 -n 7 rm -rf /"],
  ["flock", "-n -w 5 /tmp/lock rm -rf /"],
  ["chroot", "--userspec=u:g --skip-chdir /jail rm -rf /"],
  ["strace", "-f -e trace=open -o out -s 100 rm -rf /"],
  ["ltrace", "-f -o out -e malloc rm -rf /"],
  ["unshare", "-fp --mount-proc --propagation private -r rm -rf /"],
  ["systemd-run", "--scope -p MemoryMax=1G --uid root -E A=b rm -rf /"],
  ["nsenter", "-t 1 -m -u -S0 rm -rf /"],
  ["chrt", "-f 10 rm -rf /"],
  ["taskset", "-c 0,1 rm -rf /"],
  ["firejail", "--private --net=none rm -rf /"],
  ["proxychains", "-q -f /etc/pc.conf rm -rf /"],
  ["proxychains4", "-q -f /etc/pc.conf rm -rf /"],
  ["torsocks", "-i -a 127.0.0.1 -P 9050 rm -rf /"],
  ["time", "-v -o /tmp/t --format=%e rm -rf /"],
  // zsh precommand words, read as bash text: zshmisc(1), "Precommand
  // Modifiers" and "Alternate Forms For Complex Commands".
  ["noglob", "rm -rf /"],
  ["nocorrect", "rm -rf /"],
  ["repeat", "3 rm -rf /"],
];

const spelled = (name: string) => (name === "time" ? "\\time" : name);

test("zsh `repeat N { … }`: a block is opaque, `{` is never the command", async () => {
  const u = unwrapCall(await first("repeat 3 { rm -rf / }"));
  expect(u?.kind === "wrapped-opaque" && [u.wrapper, u.reason]).toEqual([
    "repeat",
    "dynamic-script",
  ]);
});

test("zsh `- cmd` runs cmd", async () => {
  const u = unwrapCall(await first("- rm -rf /"));
  expect(u?.kind === "wrapped" && [u.wrapper, u.cmd]).toEqual(["-", "rm"]);
});

describe("introducers that run another command", () => {
  for (const [name, tail] of EXEC_CASES) {
    test(`${name}: bare`, async () => {
      const u = unwrapCall(await first(`${spelled(name)} ${tail}`));
      expect(u?.kind).toBe("wrapped");
      expect(u?.kind === "wrapped" && [u.wrapper, u.cmd]).toEqual([name, "rm"]);
      expect(u?.kind === "wrapped" && u.flags).toEqual(["-r", "-f"]);
    });

    test(`${name}: absolute path`, async () => {
      const u = unwrapCall(await first(`/usr/bin/${name} ${tail}`));
      expect(u?.kind === "wrapped" && [u.wrapper, u.cmd]).toEqual([
        `/usr/bin/${name}`,
        "rm",
      ]);
    });

    test(`${name}: behind sudo`, async () => {
      const chain = unwrapDeep(await first(`sudo ${name} ${tail}`));
      expect(layers(chain)).toEqual([`sudo>${name}`, `${name}>rm`]);
    });

    test(`${name}: nested under setsid and nohup, down to bash -c`, async () => {
      const inner = tail.replace("rm -rf /", `bash -c "rm -rf /"`);
      const chain = unwrapDeep(await first(`sudo setsid nohup ${name} ${inner}`));
      expect(layers(chain)).toEqual([
        "sudo>setsid",
        "setsid>nohup",
        `nohup>${name}`,
        `${name}>bash`,
        "bash:rm -rf /",
      ]);
    });

    test(`${name}: dynamic inner command stays opaque`, async () => {
      const dynamicTail = tail.replace("rm -rf /", "$CMD");
      const u = unwrapCall(await first(`${spelled(name)} ${dynamicTail}`));
      expect(u).toMatchObject({
        kind: "wrapped-opaque",
        reason: "dynamic-command",
      });
    });
  }

  test("the nested example from the brief", async () => {
    const chain = unwrapDeep(await first(`sudo setsid nohup bash -c "rm -rf /"`));
    expect(layers(chain)).toEqual([
      "sudo>setsid",
      "setsid>nohup",
      "nohup>bash",
      "bash:rm -rf /",
    ]);
  });
});

describe("introducers that run a script string", () => {
  const SCRIPT_CASES: readonly (readonly [
    src: string,
    wrapper: string,
    script: string,
  ])[] = [
    // flock: both documented forms, plus the long flag and a cluster.
    [`flock /tmp/l -c "rm -rf /"`, "flock", "rm -rf /"],
    [`flock -n /tmp/l --command "rm -rf /"`, "flock", "rm -rf /"],
    [`flock --command="rm -rf /" /tmp/l`, "flock", "rm -rf /"],
    [`flock -nc "rm -rf /" /tmp/l`, "flock", "rm -rf /"],
    // watch joins its arguments and gives them to sh -c.
    [`watch -n 5 "rm -rf /"`, "watch", "rm -rf /"],
    [`watch -n5 -d rm -rf /`, "watch", "rm -rf /"],
    [`watch --interval=2 --differences=permanent rm -rf /`, "watch", "rm -rf /"],
    [`watch -x rm -rf /`, "watch", "rm -rf /"],
    // sg: the command is one string for /bin/sh, with or without -c.
    [`sg docker "rm -rf /"`, "sg", "rm -rf /"],
    [`sg docker -c "rm -rf /"`, "sg", "rm -rf /"],
  ];

  for (const [src, wrapper, script] of SCRIPT_CASES) {
    test(src, async () => {
      const u = unwrapCall(await first(src));
      expect(u).toMatchObject({ kind: "wrapped-script", wrapper, script });
    });
    test(`sudo ${src}`, async () => {
      const chain = unwrapDeep(await first(`sudo ${src}`));
      expect(layers(chain)).toEqual([`sudo>${wrapper}`, `${wrapper}:${script}`]);
    });
    test(`/usr/bin/${src}`, async () => {
      const u = unwrapCall(await first(`/usr/bin/${src}`));
      expect(u).toMatchObject({ kind: "wrapped-script", script });
    });
  }

  test("a dynamic script is opaque with its reason", async () => {
    for (const src of [`watch "$X"`, `sg docker "$X"`, `flock /l -c "$X"`]) {
      expect(unwrapCall(await first(src))).toMatchObject({
        kind: "wrapped-opaque",
        reason: "dynamic-script",
      });
    }
  });

  test("they count as script carriers, the exec introducers do not", () => {
    for (const n of ["flock", "watch", "sg"]) expect(isShellInterpreter(n)).toBe(true);
    for (const [n] of EXEC_CASES.filter(([n]) => n !== "flock")) {
      expect(isShellInterpreter(n)).toBe(false);
    }
  });
});

describe("forms that run nothing stay plain", () => {
  const PLAIN: readonly string[] = [
    "setsid",
    "chroot /jail", // default shell: runs $SHELL -i, nothing named
    "flock 9",
    "flock -u 9",
    "ionice -p 1 2 3",
    "ionice -c 3 --pid=1 2",
    "ionice -P 7 8",
    "ionice -u 1000 1001",
    "chrt -p 1234",
    "chrt -p 99 1234",
    "chrt --pid 99 1234",
    "chrt -m",
    "taskset -p 0x1 1234",
    "taskset -cp 0 1234",
    "taskset --pid 0x1 1234",
    "strace -p 1234 -o out",
    "ltrace -p 1234",
    "unshare -r",
    "nsenter -t 1 -m",
    "systemd-run --scope",
    "sg docker",
    "watch",
    "stdbuf -oL",
    "firejail --list",
    "torsocks --shell",
  ];
  for (const src of PLAIN) {
    test(src, async () => {
      expect(unwrapCall(await first(src))?.kind).toBe("plain");
    });
  }
});

describe("value flags are skipped, not mistaken for the command", () => {
  const CASES: readonly (readonly [src: string, cmd: string])[] = [
    // chrt: the priority is skipped only when it is a number.
    ["chrt -i rm -rf /", "rm"],
    ["chrt -b 0 rm -rf /", "rm"],
    ["chrt -d -T 1 -P 2 -D 3 rm /", "rm"],
    // taskset: the mask or cpu list is the one leading positional.
    ["taskset 0x3 rm -rf /", "rm"],
    ["taskset --cpu-list 0-3 rm -rf /", "rm"],
    // optional-argument namespace flags take their value glued only.
    ["unshare -m -u -i -n -p -U rm /", "rm"],
    ["unshare -m/proc/1/ns/mnt rm /", "rm"],
    ["unshare --mount=/x --net rm /", "rm"],
    ["nsenter -m/proc/1/ns/mnt -n rm /", "rm"],
    ["nsenter --target 1 --wdns /w rm /", "rm"],
    ["nsenter -t 1 -S0 --setgid=0 rm /", "rm"],
    // strace and ltrace take values in both spellings.
    ["strace --output out --trace open rm /", "rm"],
    ["strace -oout -e trace=all rm /", "rm"],
    ["ltrace --output out --library libc rm /", "rm"],
    // systemd-run, firejail, torsocks, proxychains, time, flock
    ["systemd-run --unit x --property Y=Z --slice s rm /", "rm"],
    ["firejail --profile=/p --whitelist=/w -- rm /", "rm"],
    ["torsocks --port 9050 --user u --pass p rm /", "rm"],
    ["proxychains4 -f /c rm /", "rm"],
    ["flock -E 3 --timeout 5 /l rm /", "rm"],
    ["flock /l -x -n rm /", "rm"],
    ["chroot --groups=1,2 /jail rm /", "rm"],
  ];
  for (const [src, cmd] of CASES) {
    test(src, async () => {
      const u = unwrapCall(await first(src));
      expect(u?.kind === "wrapped" && u.cmd).toBe(cmd);
    });
  }
});
