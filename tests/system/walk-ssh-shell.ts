// A walk, not a test: a person's shell over the real `gh codespace ssh`, whose connection is cut while something
// runs in it (githost/githost#738). What ran goes on, and the next `gh codespace ssh` offers it back. What isn't a
// person's shell (a command, a login shell inside one) is as it was. Tried in an agent's machine, and then in a
// codespace of one's own, whose githost-runner has its home elsewhere.
//
//   docker build --target agent -f crates/githostd/Dockerfile -t githost-agent:walk . &&
//     GITHOST_AGENT_IMAGE=githost-agent:walk node tests/system/walk-ssh-shell.ts                (Linux, away.ts)
//
// Runs in walk-machine.ts's serve. Prints what each step answered.
import { spawn, spawnSync } from "node:child_process";
import { ghPath } from "../gh/fetch-gh.ts";
import { field, machineWalk, type MachineWalk } from "./walk-machine.ts";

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

await machineWalk(async (w) => {
  await walkIn(w, w.codespace);
  // Here the machines share this computer's ports, so one is up at a time.
  const stopped = await w.cs("stop", "-c", w.codespace);
  let state = "";
  for (let i = 0; i < 60 && state !== "Shutdown"; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const now: unknown = JSON.parse(
      (await w.cs("list", "--json", "state")).out,
    );
    state = String(field(Array.isArray(now) ? now[0] : null, "state"));
  }
  w.check("the agent's machine stops", stopped, state === "Shutdown");
  await walkIn(w, await ownCodespace(w));
});

/** A codespace of the person's own, once it's up. */
async function ownCodespace({ base, token }: MachineWalk): Promise<string> {
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const v: unknown = await r.json();
    if (!r.ok)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${JSON.stringify(v)}`,
      );
    return v;
  };
  const me = await api("GET", "/user");
  const repo = await api("GET", `/repos/${String(field(me, "login"))}/shop`);
  const made = await api("POST", "/user/codespaces", {
    repository_id: field(repo, "id"),
    ref: "main",
  });
  const name = String(field(made, "name"));
  const until = Date.now() + 10 * 60_000;
  while (Date.now() < until) {
    const now = await api("GET", `/user/codespaces/${name}`);
    if (field(now, "state") === "Available") return name;
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("the codespace never came up");
}

async function walkIn(
  { base, session, cs, env, ran, step, fail }: MachineWalk,
  codespace: string,
): Promise<void> {
  step("In", codespace);
  const inside = (script: string): ReturnType<typeof cs> =>
    cs("ssh", "-c", codespace, "--", script);
  const gh = `${ghPath()} codespace ssh -c ${codespace}`;
  const open = (as: Record<string, string> = {}): Terminal => {
    // util-linux's script gives it a terminal, 80 by 24 as none is said.
    const p = spawn("script", ["-qec", gh, "/dev/null"], {
      env: { ...env, ...as, TERM: "xterm-256color", SHELL: "/bin/bash" },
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
  /** A command that goes on, once it has begun. */
  const runs = async (flags: readonly string[], token?: string) => {
    const p = spawn(
      ghPath(),
      [
        ...["codespace", "ssh", "-c", codespace, "--", ...flags],
        "while :; do echo cmd-$((n+=1)); sleep 0.2; done",
      ],
      {
        env: {
          ...env,
          ...(token === undefined ? {} : { GH_ENTERPRISE_TOKEN: token }),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let out = "";
    const hears = (d: Buffer): void => void (out += d.toString());
    p.stdout.on("data", hears);
    p.stderr.on("data", hears);
    const ended = new Promise<string>((done) => {
      p.on("close", (exit) => {
        done(`gh ended with ${String(exit)}`);
      });
    });
    for (let i = 0; i < 600 && !out.includes("cmd-3"); i++)
      await new Promise((r) => setTimeout(r, 100));
    return { ended, text: () => out, kill: () => p.kill() };
  };
  const check = (what: string, ok: boolean, seen: string): void => {
    step(what, JSON.stringify(seen.slice(-1200)));
    if (!ok) fail(what);
  };

  const first = open();
  first.types("echo up-$((40+2)) $GITHOST_TERMINAL\r");
  check("a shell opens", await first.shows("up-42"), first.text());
  first.types('tty; echo "$TERM"; stty size; cargo -V; echo as-$?\r');
  await first.shows("as-0");
  check("its Rust runs", first.text().includes("as-0"), first.text());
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

  // The token it was opened with is revoked (githost/githost#845). An agent's machine is asked about once a minute.
  const lent = await lendToken(base, session);
  const fourth = open({ GH_ENTERPRISE_TOKEN: lent.token });
  fourth.types("echo lent-$((6*7))\r");
  await fourth.shows("lent-42");
  fourth.types(
    "while :; do date +%s%N > /tmp/walk-still; echo still-$((n+=1)); sleep 0.2; done\r",
  );
  await fourth.shows("still-3");
  const revoked = Date.now();
  await lent.revoke();
  const why = "The sign-in or token that opened this has ended.";
  const said = await fourth.shows(why, 120);
  const took = Date.now() - revoked;
  const left = await Promise.race([
    fourth.ended,
    new Promise<string>((r) => setTimeout(r, 10_000, "still open")),
  ]);
  const [, after = ""] = fourth.text().split(why);
  check(
    `a connection githost ends says why, after ${String(took)} ms, and gh ends by itself (${String(left)})`,
    said && left !== "still open" && !after.includes("still-"),
    fourth.text(),
  );
  const wrote = (await inside("cat /tmp/walk-still; date +%s%N")).out;
  const [last = 0, now = 0] = wrote.split("\n").map(Number);
  check("and what ran goes on", now - last < 5e9, wrote);
  fourth.cut();

  // A command, in a terminal and without one, ends too: gh would otherwise wait for it, saying nothing.
  for (const flags of [["-tt"], []]) {
    const again = await lendToken(base, session);
    const { ended, text, kill } = await runs(flags, again.token);
    const since = Date.now();
    await again.revoke();
    const how = await Promise.race([
      ended,
      new Promise<string>((r) => setTimeout(r, 90_000, "still open")),
    ]);
    check(
      `a command ${flags.length > 0 ? "in a terminal" : "with none"} says why and ends, after ${String(Date.now() - since)} ms (${how})`,
      how !== "still open" && text().includes(why),
      text(),
    );
    kill();
  }

  // Its person stops it: a shell and a command there both hear why, and gh doesn't wait for either.
  const fifth = open();
  await fifth.shows("for a new shell:");
  fifth.types("\r");
  await fifth.shows("still-");
  const sixth = await runs([]);
  const stopped = Date.now();
  const stop = await cs("stop", "-c", codespace);
  check("it's asked to stop", stop.code === 0, stop.out);
  for (const [what, ends, text] of [
    ["a shell", fifth.ended.then(String), fifth.text],
    ["a command", sixth.ended, sixth.text],
  ] as const) {
    const how = await Promise.race([
      ends,
      new Promise<string>((r) => setTimeout(r, 180_000, "still open")),
    ]);
    check(
      `${what} says it's stopping and ends, after ${String(Date.now() - stopped)} ms (${how})`,
      how !== "still open" && text().includes(" is stopping."),
      text(),
    );
  }
  fifth.cut();
  sixth.kill();
}

/** A second token of the person's own, and the tokens page's way to revoke it. */
async function lendToken(
  base: string,
  session: string,
): Promise<{ token: string; revoke: () => Promise<void> }> {
  const me = await fetch(`${base}/api/v3/user`, {
    headers: { Authorization: `Bearer ${session}` },
  });
  const login = String(field(await me.json(), "login"));
  const r = await fetch(`${base}/api/v3/admin/users/${login}/authorizations`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${session}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ scopes: ["repo"], note: "lent" }),
  });
  const made: unknown = await r.json();
  if (r.status !== 201) throw new Error(`a second token: ${String(r.status)}`);
  return {
    token: String(field(made, "token")),
    revoke: async () => {
      const gone = await fetch(`${base}/settings/tokens`, {
        method: "POST",
        redirect: "manual",
        headers: { Cookie: `githost_session=${session}`, Origin: base },
        body: new URLSearchParams({
          action: "revoke",
          id: String(field(made, "id")),
        }),
      });
      const to = gone.headers.get("location") ?? "";
      if (gone.status !== 303 || !to.includes("done="))
        throw new Error(`revoking it: ${String(gone.status)} ${to}`);
    },
  };
}
