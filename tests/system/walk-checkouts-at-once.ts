// A walk, not a test: 20 jobs that start together each fetch githost/githost's whole history at an older commit of
// main, on a deployed githost (githost#1073). Before release 66 each such clone was built alone, four at a time, and
// most were turned away after two minutes.
//
//   ROUND=was-newest LOOK_OUT=<folder> GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> tests/system/walk-checkouts-at-once.ts
//
// It's a real load on the git server, about 20 whole clones a round, so tell whoever watches the deployment first.
// Each run is one round, so that they can read their logs before the next. To end it early, make a file STOP in LOOK_OUT.
//
// - `was-newest` asks for a commit that main was once at on githost, which is what a nightly's jobs ask for when
//   somebody has pushed since. It's served as main's newest is.
// - `never-newest` asks for one that only ever arrived with others after it. The engine checks each request, and
//   those that pass share one build. Run it only if the first round held. On release 69, 15 of its 20 were cut off
//   in the middle ("Worker exceeded memory limit", githost#1116). With #1116's mend all 20 came back whole.
//
// Each job's log is kept in LOOK_OUT before anything is worked out of it, since the repository goes at the end. A job
// that gets no machine (githost#1125) is a row of its own, and the round is judged on the others.
//
// Each job sends the request that the runner's own checkout sends (crates/runner/src/git.rs, `fetch`), once: the
// checkout would try again when it's turned away, and here that's what we want to see. Then git reads the pack and
// counts the commits. The repository it makes is private, and it's deleted at the end.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LiveWalk } from "../../scripts/live.ts";
import { arr, obj, str } from "../api/types.ts";

export const minutes = 45;

const JOBS = 20;
/** How long a job may wait for a machine after all the others are done. */
const ALONE_MS = Number(process.env["ALONE_S"] ?? 300) * 1000;
/** How long after the push the jobs all ask, so that a machine that was slow to start asks with the others. */
const GATHER_S = 75;
const ROUNDS = [
  { name: "was-newest", sha: "f8c6f1a6524aa382ac7d67bf95453d66fcdb32c7" },
  { name: "never-newest", sha: "7b2452060492c5847b28e02494c52b47542343ed" },
] as const;

/** What one job says of its fetch. */
interface Fetched {
  readonly job: string;
  readonly came: string;
  /** When it asked, in seconds since 1970. */
  readonly asked: number;
  readonly http: string | undefined;
  readonly firstByte: number;
  readonly took: number;
  readonly bytes: number;
  readonly commits: number;
  /** githost's own words beside the pack. */
  readonly said: string;
}

const FETCH = `#!/bin/bash
# fetch.sh <commit> <when to start, in seconds since 1970>
want="$1"
say="want $want side-band-64k ofs-delta shallow no-progress agent=githost-job-runner"
{ printf '%04x%s\\n' $((\${#say} + 5)) "$say"; printf '00000009done\\n'; } > ask
now=$(date +%s)
if [ "$now" -lt "$2" ]; then sleep $(($2 - now)); fi
echo "asked: $(date +%s.%N)"
curl -sS -m 900 -o answer -w 'http: %{http_code}\\nfirst byte: %{time_starttransfer}\\ntook: %{time_total}\\nbytes: %{size_download}\\n' \\
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/x-git-upload-pack-request' \\
  --data-binary @ask "$GITHUB_SERVER_URL/githost/githost/git-upload-pack"
python3 - <<'END'
data = open("answer", "rb")
pack = open("the.pack", "wb")
while len(size := data.read(4)) == 4:
    try:
        n = int(size, 16)
    except ValueError:
        print("said:", (size + data.read(300)).decode(errors="replace"))
        break
    if n < 4:
        continue
    line = data.read(n - 4)
    if line[:1] == b"\\x01":
        pack.write(line[1:])
    elif line.strip() != b"NAK":
        print("said:", line[1:].decode(errors="replace").strip())
END
rm answer
git init -q whole && mv the.pack whole/ && cd whole
git index-pack --stdin < the.pack > /dev/null && echo "commits: $(git rev-list --count "$want")"
`;

const workflow = (sha: string, at: number): string =>
  [
    "on: push",
    "jobs:",
    "  fetch:",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 20",
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    `        n: [${Array.from({ length: JOBS }, (_, i) => String(i + 1)).join(", ")}]`,
    "    steps:",
    "      - uses: actions/checkout@v4",
    `      - run: bash fetch.sh ${sha} ${String(at)}`,
    "        env:",
    "          TOKEN: ${{ github.token }}",
    "",
  ].join("\n");

/** What came of a job's fetch, in words, so that nobody reads a missing one as a whole one. */
function outcome(job: Record<string, unknown>, log: string): string {
  if (!/Z asked: /.test(log))
    return job["status"] === "queued"
      ? "no machine, never fetched"
      : `never fetched (${String(job["conclusion"])})`;
  if (/Z commits: [1-9]/.test(log)) return "whole";
  return /cut short|exceeded memory/i.test(log)
    ? "cut off"
    : "asked, and not whole";
}

export default async function walk(w: LiveWalk): Promise<void> {
  const { step, check, api } = w;
  const round = ROUNDS.find((r) => r.name === process.env["ROUND"]);
  const kept = process.env["LOOK_OUT"];
  if (round === undefined || kept === undefined)
    throw new Error("ROUND (was-newest or never-newest) and LOOK_OUT");
  mkdirSync(kept, { recursive: true });
  const stop = join(kept, "STOP");
  const name = `walk-clones-${Date.now().toString(36)}`;
  let repo: string | undefined;
  const list = async (
    path: string,
    of: string,
  ): Promise<Record<string, unknown>[]> =>
    arr(obj((await api("GET", path)).body)[of]).map((r) => obj(r));
  const put = async (
    path: string,
    text: string,
    message: string,
  ): Promise<void> => {
    const { status } = await api(
      "PUT",
      `/repos/${String(repo)}/contents/${path}`,
      {
        message,
        content: Buffer.from(text).toString("base64"),
      },
    );
    check(`${path} is there`, status === 201, status);
  };
  const logOf = async (id: string): Promise<string> => {
    let log = "";
    for (let after = 0, more = true; more;) {
      const part = obj(
        (
          await api(
            "GET",
            `/repos/${String(repo)}/actions/jobs/${id}/logs/live?after=${String(after)}`,
          )
        ).body,
      );
      log += String(part["text"]);
      const next = Number(part["next"]);
      more = next > after;
      after = next;
    }
    return log;
  };
  try {
    step("makes a repository");
    const me = str(obj((await api("GET", "/user")).body)["login"], "a login");
    const made = await api("POST", "/user/repos", {
      name,
      private: true,
      auto_init: true,
    });
    check("the repository is made", made.status === 201, made.status);
    repo = `${me}/${name}`;
    await put("fetch.sh", FETCH, "Add what each job does");

    step(`${round.name}: ${String(JOBS)} jobs ask for ${round.sha}`);
    const at = Math.floor(Date.now() / 1000) + GATHER_S;
    const file = `.github/workflows/${round.name}.yml`;
    await put(
      file,
      workflow(round.sha, at).replace(
        "on: push",
        `on: { push: { paths: ["${file}"] } }`,
      ),
      `Start ${round.name}`,
    );
    let jobs: Record<string, unknown>[] = [];
    let alone: number | undefined;
    for (const end = Date.now() + 18 * 60_000; Date.now() < end;) {
      await sleep(5000);
      if (existsSync(stop)) {
        console.log("told to stop");
        break;
      }
      const run = (
        await list(`/repos/${repo}/actions/runs`, "workflow_runs")
      ).find((r) => r["path"] === file);
      if (run === undefined) continue;
      jobs = await list(
        `/repos/${repo}/actions/runs/${String(run["id"])}/jobs?per_page=100`,
        "jobs",
      );
      const waiting = jobs.filter((j) => j["status"] === "queued").length;
      const done = jobs.filter((j) => j["status"] === "completed").length;
      if (done === JOBS) break;
      if (jobs.length < JOBS || waiting + done < JOBS) {
        alone = undefined;
        continue;
      }
      alone ??= Date.now();
      if (Date.now() - alone >= ALONE_MS) break;
    }
    const all: Fetched[] = [];
    for (const job of jobs) {
      const id = String(job["id"]);
      const log = await logOf(id).catch(
        (e: unknown) => `no log: ${e instanceof Error ? e.name : "unknown"}`,
      );
      writeFileSync(join(kept, `${round.name}-${id}.txt`), log);
      const of = (what: string): string | undefined =>
        new RegExp(`Z ${what}: (.*)`).exec(log)?.[1];
      all.push({
        job: String(job["name"]),
        came: outcome(job, log),
        asked: Number(of("asked")),
        http: of("http"),
        firstByte: Number(of("first byte")),
        took: Number(of("took")),
        bytes: Number(of("bytes")),
        commits: Number(of("commits")),
        said: [...log.matchAll(/Z said: (.*)/g)].map((m) => m[1]).join(" | "),
      });
    }
    const asked = all.filter((r) => Number.isFinite(r.asked));
    const first = Math.min(...asked.map((r) => r.asked));
    console.log(
      asked.length === 0
        ? "no job asked"
        : `first asked at ${new Date(first * 1000).toISOString()}`,
    );
    const most = Math.max(
      ...asked.map((r) => r.commits).filter((n) => Number.isFinite(n)),
    );
    const order = (r: Fetched): number =>
      Number.isFinite(r.took) ? r.took : Infinity;
    console.table(
      all
        .toSorted((a, b) => (order(a) < order(b) ? -1 : 1))
        .map((r) => ({
          ...r,
          came:
            r.came === "whole" && r.commits !== most
              ? "fewer commits than the others"
              : r.came,
          asked: Math.round((r.asked - first) * 10) / 10,
        })),
    );
    const whole = asked.filter((r) => r.came === "whole" && r.commits === most);
    check(
      `${round.name}: every job that asked has the whole history, at its first try`,
      asked.length > 0 && whole.length === asked.length,
      `${String(whole.length)} whole of ${String(asked.length)} that asked, ${String(JOBS - asked.length)} never fetched`,
    );
  } finally {
    step("clears up");
    if (repo !== undefined) {
      for (const run of await list(
        `/repos/${repo}/actions/runs`,
        "workflow_runs",
      ))
        if (run["status"] !== "completed")
          await api(
            "POST",
            `/repos/${repo}/actions/runs/${String(run["id"])}/cancel`,
          );
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
  }
}
