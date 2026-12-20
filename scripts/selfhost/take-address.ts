// Giving an instance another's address: a restored instance takes the place of the one it was restored from
// (docs/selfhost/backup.md).
//
//   pnpm selfhost --host <the address> --prefix <new> --take-address-from <old> [--confirm <old>] [--undo]
//
// Without --confirm it only looks, and says what it found and what would change. With it:
//   1. `old` is quieted (quiet.ts), so the two never work at once on the same data;
//   2. `old`'s routes at the address are parked where nothing answers, since a Worker can't take a route
//      another has, and `cf` has no command that deletes one;
//   3. `new` is deployed with the address as its host, web last, which takes each hostname from `old`;
//   4. what answers at the address is asked.
// Until a hostname or route is `new`'s, the quiet `old` answers it 503, so nobody is told anything final.
//
// The move is written down in `new`'s secrets folder before anything changes. From that the same command carries
// on after a stop, and --undo goes back: `new` quiet, the address `old`'s again, then `old` as it was.
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { COMPATIBILITY_DATE } from "../../config/worker-config.ts";
import { WORKERS, type Role } from "../../config/workers.ts";
import { holders, type Holder } from "./dns.ts";
import { readLiveVersion } from "./keep-live.ts";
import {
  examine,
  must,
  quiet,
  unquiet,
  writeProject,
  type Place,
  type Quieted,
  type QuietPorts,
} from "./quiet.ts";
import { readServing, servingProblems } from "./serving.ts";
import type { Checked } from "./sign-in.ts";

/** A move, as its file keeps it. */
export interface Move {
  /** The address moving, and the one `to` had before. */
  readonly address: string;
  readonly own: string;
  /** The two instances' prefixes. */
  readonly from: string;
  readonly to: string;
  /**
   * quieting: `from` still has the address. moving: its routes and hostnames are going to `to`. moved: done.
   * undoing: they're going back. undone: `from` is as it was, and `to` is quiet until it's deployed again.
   */
  readonly stage: "quieting" | "moving" | "moved" | "undoing" | "undone";
  /** The hostnames each of `from`'s Workers had. */
  readonly domains: Readonly<Partial<Record<Role, readonly string[]>>>;
  readonly quieted: Quieted;
  /** What each of `asked`'s paths answered at `own` before the move: what it has to answer at the address. */
  readonly answers: Answers;
  /** What quieting `to` changed, once an undo has. */
  readonly toQuieted?: Quieted | undefined;
}

/** What an address answers, by the address with `*` for its host. */
export type Answers = Readonly<Record<string, string>>;

const fileIn = (secretsDir: string): string => join(secretsDir, "move.json");

export function readMove(secretsDir: string): Move | undefined {
  const file = fileIn(secretsDir);
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as Move)
    : undefined;
}

/** Whole or not at all: it's the only way back. */
export function writeMove(secretsDir: string, m: Move): void {
  const file = fileIn(secretsDir);
  writeFileSync(`${file}.tmp`, JSON.stringify(m, null, 2) + "\n", {
    mode: 0o600,
  });
  renameSync(`${file}.tmp`, file);
}

export function forgetMove(secretsDir: string): void {
  rmSync(fileIn(secretsDir), { force: true });
}

/** An instance's hostnames, its main one first. */
export const hostnamesOf = (
  host: string,
): readonly [string, string, string, string] => [
  host,
  `www.${host}`,
  `api.${host}`,
  `mcp.${host}`,
];

const holderOf = (role: Role, prefix: string): string => `${prefix}-${role}`;

/** Which Worker of an instance has each of its hostnames. */
const HOLDS: readonly (readonly [Role, (host: string) => string])[] = [
  ["web", (h) => h],
  ["web", (h) => `www.${h}`],
  ["api", (h) => `api.${h}`],
  ["mcp", (h) => `mcp.${h}`],
];

export interface MovePorts extends Omit<QuietPorts, "keep"> {
  readonly load: () => Move | undefined;
  readonly save: (m: Move) => void;
  /** Deploys `to` at the address: what it exits with. */
  readonly deploy: () => Promise<number | null>;
  /** Sets the address `to`'s secrets folder says it has. */
  readonly setOwn: (host: string) => void;
  /** Sign-in, MCP and the API at `host`, with the token git has for `to`'s own address; undefined with no token. */
  readonly signIn: (host: string) => Promise<Checked | undefined>;
  /** GET `to`'s API at `own` as that token's account; undefined with no token, or when it's refused. */
  readonly api: (path: string) => Promise<unknown>;
}

export interface MoveOf {
  readonly address: string;
  readonly own: string;
  readonly from: string;
  readonly to: string;
  /** The zone `address` is in. */
  readonly zone: string;
  /** This checkout's commit: what `to` runs, and is deployed from again. */
  readonly commit: string;
  /** The first of `to`'s rate limiters' ids, as the deploy is given it. */
  readonly namespace: string;
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** Everything that stands in the way of the move. Reads only. */
export async function moveProblems(
  m: MoveOf,
  ports: MovePorts,
): Promise<string[]> {
  const { run, now } = ports;
  const problems: string[] = [];
  const account = await holders(run);
  const at = (host: string, prefix: string) => {
    for (const [role, name] of HOLDS) {
      const holder = account.find((w) => w.hostnames.includes(name(host)));
      if (holder?.name !== holderOf(role, prefix))
        problems.push(
          `${name(host)} is ${holder === undefined ? "nobody's" : `${holder.name}'s`}, not ${holderOf(role, prefix)}'s`,
        );
    }
  };
  at(m.address, m.from);
  at(m.own, m.to);

  // `to` is deployed again from here, so it has to be this code already: what was looked at is what moves.
  const serving = await Promise.all(
    WORKERS.map((w) => readServing(run, holderOf(w.role, m.to))),
  );
  problems.push(
    ...servingProblems(serving, m.commit, new Date(now()).toISOString()),
  );
  const web = await readLiveVersion(run, holderOf("web", m.to));
  if (typeof web === "string") problems.push(web);
  else {
    const has = web.limiters["AnonLimiter"];
    if (has !== undefined && has !== m.namespace)
      problems.push(
        `${m.to}'s rate limiters start at ${has}: give --namespace ${has}`,
      );
  }

  // Both, because undoing it quiets `to`.
  const looked = await Promise.all(
    [m.from, m.to].map((prefix) =>
      examine(prefix, run).then(
        ({ running }) =>
          running
            .filter((c) => /^(Backup|Restore)Domain\//.test(c))
            .map(
              (c) =>
                `${prefix} is ${c.startsWith("Backup") ? "being backed up" : "restoring"}: wait for it to end`,
            ),
        (e: unknown) => [message(e)],
      ),
    ),
  );
  problems.push(...looked.flat());
  const answer = await ports
    .fetch(`https://${m.own}/`, { signal: AbortSignal.timeout(20_000) })
    .then((r) => (r.status < 500 ? undefined : `answers ${String(r.status)}`))
    .catch((e: unknown) => `doesn't answer (${message(e)})`);
  if (answer !== undefined) problems.push(`${m.own} ${answer}`);
  return problems;
}

/**
 * The repositories `to`'s restore brought back private that the backup had public, and that still are private.
 * Once somebody works in one at the address, only its owner can publish it.
 */
export async function waitingToBePublic(
  api: MovePorts["api"],
): Promise<readonly string[] | undefined> {
  const restore = await api("/api/admin/restore");
  const names: unknown = Reflect.get(Object(restore), "wasPublic");
  if (!Array.isArray(names)) return undefined;
  const waiting: string[] = [];
  for (const name of names.map(String)) {
    const repo = await api(`/api/v3/repos/${name}`);
    if (Reflect.get(Object(repo), "private") !== false) waiting.push(name);
  }
  return waiting;
}

/** What whoever runs the move should know before it. */
export function moveNotes(
  m: MoveOf,
  waiting: readonly string[] | undefined,
): string[] {
  return [
    `${m.from} stops answering and working. Jobs and agents' sessions running on it are stopped, and work they haven't pushed stays behind. Its data isn't touched.`,
    `What people did on ${m.from} since the backup isn't on ${m.to}, and doesn't come across.`,
    `${m.to} leaves ${m.own}: whoever uses it there moves to ${m.address} too.`,
    `People sign in to ${m.to} with its own sign-in apps. Each has to allow callbacks under https://${m.address}/ already. This can't check that.`,
    waiting === undefined
      ? `Couldn't look for repositories still waiting to be made public: git has no site administrator's token for https://${m.own}. Look at wasPublic in GET /api/admin/restore first.`
      : waiting.length === 0
        ? "No restored repository is waiting to be made public."
        : `${waiting.length === 1 ? "A repository that was public is still private, so nobody could clone it" : `${String(waiting.length)} repositories that were public are still private, so nobody could clone them`} without signing in: ${waiting.slice(0, 20).join(", ")}${waiting.length > 20 ? ", …" : ""}. Publish first: once somebody has worked in a repository, only its owner can.`,
    `Both instances back up under the address's name, so ${m.to}'s backups go beside ${m.from}'s from now on. Whoever restores one later should name it (\`dir\`): the newest from before the move may hold the damaged data.`,
    `Undoing it (--undo) puts ${m.from} back as it was. What people do on ${m.to} at the address doesn't go with it.`,
  ];
}

/** A host under the zone that nothing answers at, for the routes a Worker gives up. */
const parkedAt = (zone: string, prefix: string): string =>
  `parked-${prefix}.${zone}`;

/** Set where one of an instance's Workers answers. Its route patterns become exactly these. */
async function place(
  prefix: string,
  role: Role,
  at: Place,
  ports: MovePorts,
): Promise<void> {
  const dir = (ports.write ?? writeProject)(
    prefix,
    role,
    { id: "", compatibility_date: COMPATIBILITY_DATE },
    at,
  );
  const r = await must(
    ports.run,
    ["workers", "triggers", "deploy", "--mode", "production"],
    { cwd: dir },
  );
  // With a sign-in that reaches only some of the account's zones, `cf` adds routes and leaves the others.
  if (/have not been deleted/.test(r.stdout + r.stderr))
    throw new Error(
      `${holderOf(role, prefix)} kept routes it should have given up: cf's sign-in has to reach every zone in the account`,
    );
}

/** The Workers that take paths on the instance's own host, with their patterns. */
const ROUTED = WORKERS.flatMap((w) =>
  w.apex === undefined ? [] : [{ role: w.role, paths: w.apex }],
);

async function park(
  prefix: string,
  zone: string,
  ports: MovePorts,
): Promise<void> {
  for (const { role, paths } of ROUTED)
    await place(
      prefix,
      role,
      { domains: [], routes: paths.map((p) => parkedAt(zone, prefix) + p) },
      ports,
    );
}

/**
 * An address for each Worker that answers at the instance's host or beside it, with `*` for the host. At each,
 * that Worker's answer to a stranger is one that web, which gets whatever no route takes, wouldn't give.
 */
export const ASKED: readonly string[] = [
  "https://*/",
  "https://api.*/api/v3/meta",
  "https://mcp.*/mcp",
  "https://*/api/v3/meta",
  "https://*/mcp",
  "https://*/.well-known/oauth-authorization-server",
];

async function answersAt(
  host: string,
  { fetch }: Pick<MovePorts, "fetch">,
): Promise<Answers> {
  const answers: Record<string, string> = {};
  for (const url of ASKED)
    answers[url] = await fetch(url.replace("*", host), {
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    })
      .then((r) => String(r.status))
      .catch((e: unknown) => `no answer (${message(e)})`);
  return answers;
}

/**
 * Which instance has each hostname of `host` now, and what each address answers. `wrong` when one answers
 * otherwise than `expected`: a path whose route didn't move gets the web Worker's 404.
 */
export async function whoAnswers(
  host: string,
  ports: Pick<MovePorts, "run" | "fetch">,
  expected: Answers = {},
): Promise<{ readonly lines: readonly string[]; readonly wrong: boolean }> {
  const account: readonly Holder[] = await holders(ports.run);
  const lines = hostnamesOf(host).map(
    (name) =>
      `${name}: ${account.find((w) => w.hostnames.includes(name))?.name ?? "nobody's"}`,
  );
  let wrong = false;
  for (const [url, said] of Object.entries(await answersAt(host, ports))) {
    const before = expected[url];
    const differs = before !== undefined && before !== said;
    if (differs) wrong = true;
    lines.push(
      `${url.replace("*", host)} answers ${said}${differs ? `, not ${before}` : ""}`,
    );
  }
  return { lines, wrong };
}

/** How long the moved address has to answer, everywhere and for every Worker. */
const ANSWERS_MS = 5 * 60_000;

/** Give `m.to` the address of `m.from`, from wherever an earlier run stopped. Throws saying where it stands. */
export async function takeAddress(m: MoveOf, ports: MovePorts): Promise<void> {
  const { run, say, save } = ports;
  let move = ports.load();
  if (move === undefined) {
    const account = await holders(run);
    const domains = Object.fromEntries(
      WORKERS.flatMap(({ role }) => {
        const held = account.find((w) => w.name === holderOf(role, m.from));
        return held === undefined || held.hostnames.length === 0
          ? []
          : [[role, held.hostnames]];
      }),
    ) as Move["domains"];
    const answers = await answersAt(m.own, ports);
    say(`\n▸ Quieting ${m.from}`);
    await quiet(m.from, m.address, {
      ...ports,
      keep: (quieted) => {
        const { address, own, from, to } = m;
        move = {
          ...{ address, own, from, to, stage: "quieting" as const },
          ...{ domains, quieted, answers },
        };
        save(move);
      },
    });
  } else if (move.stage === "quieting") {
    say(`\n▸ Quieting ${m.from}, from where it stopped`);
    await quiet(
      m.from,
      m.address,
      { ...ports, keep: () => undefined },
      move.quieted,
    );
  } else if (move.stage !== "moving")
    throw new Error(
      move.stage === "moved"
        ? `${m.to} has ${m.address} already`
        : `this move is being undone: run it with --undo to finish that`,
    );
  if (move === undefined) throw new Error("the move wasn't written down");

  if (move.stage === "quieting") {
    say(`\n▸ Parking ${m.from}'s routes`);
    await park(m.from, m.zone, ports);
    move = { ...move, stage: "moving" };
    save(move);
  }
  say(`\n▸ Deploying ${m.to} at ${m.address}`);
  const code = await ports.deploy();
  if (code !== 0)
    throw new Error(`the deploy of ${m.to} failed (${String(code)})`);

  say(`\n▸ Who answers at ${m.address}`);
  const until = ports.now() + ANSWERS_MS;
  for (;;) {
    const { lines, wrong } = await whoAnswers(m.address, ports, move.answers);
    if (!wrong || ports.now() >= until) {
      for (const line of lines) say(`  ${line}`);
      if (wrong)
        throw new Error(`not all of ${m.address} answers as ${m.to} should`);
      break;
    }
    await ports.sleep(10_000);
  }
  const signedIn = await ports.signIn(m.address);
  say(
    signedIn === undefined
      ? `  !! git has no token for https://${m.own}, so nothing checked sign-in: sign in yourself now`
      : `  ${signedIn.name}: ${signedIn.detail}`,
  );
  if (signedIn?.ok === false)
    throw new Error(`sign-in fails at ${m.address}: ${signedIn.detail}`);
  save({ ...move, stage: "moved" });
}

/** Give the address back to `m.from`, from any stage of the move or of an undo that stopped. */
export async function undoTakeAddress(
  m: MoveOf,
  ports: MovePorts,
): Promise<void> {
  const { run, say, save } = ports;
  let move = ports.load();
  if (move === undefined || move.stage === "undone")
    throw new Error(`no move of ${m.address} to ${m.to} is written down here`);
  if (move.stage !== "quieting") {
    move = { ...move, stage: "undoing" };
    save(move);
    // It has the same data, and what people did on it since: both at work would do everything twice.
    say(`\n▸ Quieting ${m.to}`);
    const has =
      (await holders(run)).find((w) => w.name === holderOf("web", m.to))
        ?.hostnames ?? [];
    await quiet(
      m.to,
      has.includes(m.address) ? m.address : m.own,
      {
        ...ports,
        keep: (toQuieted) => {
          move = { ...move!, toQuieted };
          save(move);
        },
      },
      move.toQuieted,
    );
    say(`\n▸ Giving ${m.address} back to ${m.from}`);
    await park(m.to, m.zone, ports);
  }
  for (const { role } of [...WORKERS].reverse()) {
    const domains = move.domains[role] ?? [];
    const paths = ROUTED.find((r) => r.role === role)?.paths ?? [];
    if (domains.length > 0 || paths.length > 0)
      await place(
        m.from,
        role,
        { domains, routes: paths.map((p) => m.address + p) },
        ports,
      );
  }
  say(`\n▸ Starting ${m.from} again`);
  await unquiet(move.quieted, ports);
  ports.setOwn(m.own);
  save({ ...move, stage: "undone" });
  say(`\n▸ Who answers at ${m.address}`);
  for (const line of (await whoAnswers(m.address, ports)).lines)
    say(`  ${line}`);
}
