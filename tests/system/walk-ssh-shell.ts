// A walk, not a test: a person's shell over the real `gh codespace ssh`, whose connection is cut while something
// runs in it (githost/githost#738). What ran goes on, and the next `gh codespace ssh` offers it back. What isn't a
// person's shell (a command, a login shell inside one) is as it was.
//
//   docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-ssh-shell.ts                (Linux, away.ts)
//
// Runs in walk-machine.ts's serve. Prints what each step answered.
import { spawn, spawnSync } from "node:child_process";
import { ghPath } from "../gh/fetch-gh.ts";
import { machineWalk } from "./walk-machine.ts";

/** A person's terminal with `gh codespace ssh` in it. */
interface Terminal {
  readonly types: (what: string) => void;
  /** Waits until it shows `what`: whether it did. */
  readonly shows: (what: string, seconds?: number) => Promise<boolean>;
  readonly text: () => string;
  /** The connection goes, with nothing said to either end. */
  readonly cut: () => void;
  readonly ended: Promise<number | null>;
}

await machineWalk(async ({ codespace, env, inside, ran, step, fail }) => {
  const gh = `${ghPath()} codespace ssh -c ${codespace}`;
  const open = (): Terminal => {
    // util-linux's script gives it a terminal, 80 by 24 as none is said.
    const p = spawn("script", ["-qec", gh, "/dev/null"], {
      env: { ...env, TERM: "xterm-256color", SHELL: "/bin/bash" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let out = "";
    p.stdout.on("data", (d: Buffer) => (out += d.toString()));
    return {
      types: (what) => p.stdin.write(what),
      shows: async (what, seconds = 60) => {
        const until = Date.now() + seconds * 1000;
        while (!out.includes(what) && Date.now() < until)
          await new Promise((r) => setTimeout(r, 100));
        return out.includes(what);
      },
      text: () => out,
      cut: () => {
        spawnSync("pkill", ["-KILL", "-f", gh]);
      },
      ended: new Promise((done) => {
        p.on("close", (code) => {
          done(code);
        });
      }),
    };
  };
  const check = (what: string, ok: boolean, seen: string): void => {
    step(what, JSON.stringify(seen.slice(-1200)));
    if (!ok) fail(what);
  };

  const first = open();
  first.types("echo up-$((40+2)) $GITHOST_TERMINAL\r");
  check("a shell opens", await first.shows("up-42"), first.text());
  first.types('tty; echo "$TERM"; stty size; type cargo; echo as-$?\r');
  await first.shows("as-0");
  check("with its PATH", first.text().includes("as-0"), first.text());
  first.types("bash -lc 'echo in-$((1+1))'\r");
  check("a login shell inside", await first.shows("in-2"), first.text());
  first.types(
    "for i in $(seq 1 600); do echo line-$i; echo $i > /tmp/walk-went-on; sleep 1; done\r",
  );
  await first.shows("line-3");
  first.cut();
  await first.ended;
  const at = Number((await inside("cat /tmp/walk-went-on")).out);
  await new Promise((r) => setTimeout(r, 5000));
  const later = await inside("cat /tmp/walk-went-on");
  check(
    "what ran goes on after the cut, and a command asks nothing",
    Number(later.out) > at && !later.out.includes("dropped"),
    `${String(at)}, then ${later.out}`,
  );

  // Nobody is there to answer a script's shell.
  const piped = await ran(
    ghPath(),
    ["codespace", "ssh", "-c", codespace],
    "echo piped-$((6*7))\nexit\n",
  );
  check(
    "a script piped in gets a shell and no question",
    piped.out.includes("piped-42") && !piped.out.includes("dropped"),
    piped.out,
  );

  const second = open();
  const asked = await second.shows("for a new shell:");
  check("the next one offers it", asked, second.text());
  second.types("\r");
  check(
    "and shows it as it is, going on",
    (await second.shows("line-1\r")) &&
      (await second.shows(`line-${String(Number(later.out) + 15)}`)),
    second.text(),
  );
  second.types("\u0003");
  await new Promise((r) => setTimeout(r, 1000));
  second.types("exit 3\r");
  const code = await second.ended;
  check(
    "it ends as its shell does",
    code !== 0,
    `gh ended with ${String(code)}`,
  );

  const third = open();
  third.types("echo fresh-$((6*7))\r");
  check(
    "with nothing left, nothing is asked",
    (await third.shows("fresh-42")) && !third.text().includes("dropped"),
    third.text(),
  );
  third.types("exit\r");
  check("and it ends", (await third.ended) === 0, third.text());
});
