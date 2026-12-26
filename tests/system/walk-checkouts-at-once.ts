// A walk, not a test: 20 jobs that start together each fetch githost/githost's whole history at an older commit of
// main, on a deployed githost (githost#1073). Before release 66 each such clone was built alone, four at a time, and
// most were turned away after two minutes.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> tests/system/walk-checkouts-at-once.ts
//
// It's a real load on the git server, about 20 whole clones a round, so tell whoever watches the deployment first.
//
// - `was-newest` asks for a commit that main was once at on githost, which is what a nightly's jobs ask for when
//   somebody has pushed since. It's served as main's newest is.
// - `never-newest` asks for one that only ever arrived with others after it. The engine checks each request, and
//   those that pass share one build. It runs only if the first round held. On release 69, 15 of its 20 were cut off
//   in the middle ("Worker exceeded memory limit").
//
// Each job sends the request that the runner's own checkout sends (crates/runner/src/git.rs, `fetch`), once: the
// checkout would try again when it's turned away, and here that's what we want to see. Then git reads the pack and
// counts the commits. The repository it makes is private, and it's deleted at the end.
import { setTimeout as sleep } from "node:timers/promises";
import type { LiveWalk } from "../../scripts/live.ts";
import { arr, obj, str } from "../api/types.ts";

export const minutes = 45;

const JOBS = 20;
/** How long after the push the jobs all ask, so that a machine that was slow to start asks with the others. */
const GATHER_S = 75;
const ROUNDS = [
  { name: "was-newest", sha: "f8c6f1a6524aa382ac7d67bf95453d66fcdb32c7" },
  { name: "never-newest", sha: "7b2452060492c5847b28e02494c52b47542343ed" },
] as const;

/** What one job says of its fetch. */
interface Fetched {
  readonly job: string;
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

export default async function walk(w: LiveWalk): Promise<void> {
  const { step, check, api } = w;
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

    for (const round of ROUNDS) {
      step(`${round.name}: ${String(JOBS)} jobs ask for ${round.sha}`);
      const at = Math.floor(Date.now() / 1000) + GATHER_S;
      // A file of its own each, so that a round's push starts that round alone.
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
      for (const end = Date.now() + 18 * 60_000; Date.now() < end;) {
        await sleep(15_000);
        const run = (
          await list(`/repos/${repo}/actions/runs`, "workflow_runs")
        ).find((r) => r["path"] === file);
        if (run === undefined) continue;
        jobs = await list(
          `/repos/${repo}/actions/runs/${String(run["id"])}/jobs?per_page=100`,
          "jobs",
        );
        if (
          jobs.length === JOBS &&
          jobs.every((j) => j["status"] === "completed")
        )
          break;
      }
      const all: Fetched[] = [];
      for (const job of jobs) {
        const log = await logOf(String(job["id"]));
        const of = (what: string): string | undefined =>
          new RegExp(`Z ${what}: (.*)`).exec(log)?.[1];
        const row: Fetched = {
          job: String(job["name"]),
          asked: Number(of("asked")),
          http: of("http"),
          firstByte: Number(of("first byte")),
          took: Number(of("took")),
          bytes: Number(of("bytes")),
          commits: Number(of("commits")),
          said: [...log.matchAll(/Z said: (.*)/g)].map((m) => m[1]).join(" | "),
        };
        all.push(row);
        if (!(row.commits > 0)) console.log(log.slice(-1500));
      }
      const first = Math.min(...all.map((r) => r.asked));
      console.log(`first asked at ${new Date(first * 1000).toISOString()}`);
      console.table(
        all
          .map((r) => ({
            ...r,
            asked: Math.round((r.asked - first) * 10) / 10,
          }))
          .sort((a, b) => a.took - b.took),
      );
      const whole = all.filter(
        (r) => r.commits > 0 && r.commits === all[0]?.commits,
      );
      check(
        `${round.name}: every job has the whole history, at its first try`,
        whole.length === JOBS,
        `${String(whole.length)} of ${String(JOBS)}`,
      );
      if (whole.length !== JOBS) break;
    }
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
