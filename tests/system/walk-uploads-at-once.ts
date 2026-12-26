// A walk, not a test: 20 jobs that start together each upload a 90 MB file to one release, on a deployed githost, then
// download it and compare. Uploads in one instance of repo's Worker share its 128 MB (apps/repo/src/exact-body.ts).
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> tests/system/walk-uploads-at-once.ts
//
// It's a real load, so tell whoever watches the deployment first. To end it early, make a file STOP in LOOK_OUT. Each
// job's log is kept there before anything is worked out of it, since the repository goes at the end.
//
// Each upload is sent once, and stopped after five minutes, so that one that fails or stops partway shows. A job that
// gets no machine is a row of its own, and the round is judged on the others. The repository it makes is private.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LiveWalk } from "../../scripts/live.ts";
import { arr, obj, str } from "../api/types.ts";

export const minutes = 30;

const JOBS = 20;
const BYTES = 90_000_000;
/** How long after the push the jobs all send, so that a machine that was slow to start sends with the others. */
const GATHER_S = 75;
/** How long a job may wait for a machine after all the others are done. */
const ALONE_MS = 300_000;

const UPLOAD = `#!/bin/bash
# upload.sh <n> <release> <when to start, in seconds since 1970>
head -c ${String(BYTES)} /dev/urandom > file
at="$GITHUB_SERVER_URL/api/v3/repos/$GITHUB_REPOSITORY/releases"
now=$(date +%s)
if [ "$now" -lt "$3" ]; then sleep $(($3 - now)); fi
echo "asked: $(date +%s.%N)"
curl -sS -m 300 -o answer -w 'http: %{http_code}\\nsent: %{size_upload}\\ntook: %{time_total}\\n' -X POST \\
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/octet-stream' -H 'Expect:' \\
  -T file "$at/$2/assets?name=file-$1.bin"
id=$(python3 -c 'import json; print(json.load(open("answer")).get("id", ""))' || true)
if [ -z "$id" ]; then echo "said: $(head -c 300 answer | tr '\\n' ' ')"; exit 1; fi
curl -sS -m 300 -L -o back -H "Authorization: Bearer $TOKEN" -H 'Accept: application/octet-stream' "$at/assets/$id"
if [ "$1" = 1 ]; then
  # What a workflow writes to publish a release (docs/using/ci.md), once.
  echo built > built.txt
  gh release create v2 -R "$GITHUB_REPOSITORY" --notes Built built.txt &&
    gh release download v2 -R "$GITHUB_REPOSITORY" -O got.txt && cmp built.txt got.txt &&
    echo "gh release: made, and its file is the same"
fi
if cmp -s file back; then echo "back: the same"; else echo "back: DIFFERENT, $(stat -c %s back) bytes"; exit 1; fi
`;

const workflow = (release: string, at: number): string =>
  [
    'on: { push: { paths: [".github/workflows/uploads.yml"] } }',
    "permissions: { contents: write }",
    "jobs:",
    "  upload:",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 15",
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    `        n: [${Array.from({ length: JOBS }, (_, i) => String(i + 1)).join(", ")}]`,
    "    steps:",
    "      - uses: actions/checkout@v4",
    `      - run: bash upload.sh \${{ matrix.n }} ${release} ${String(at)}`,
    "        env:",
    "          TOKEN: ${{ github.token }}",
    // In the step's env, where the runner hands it to gh for this host (docs/using/ci.md).
    "          GH_TOKEN: ${{ github.token }}",
    "",
  ].join("\n");

export default async function walk(w: LiveWalk): Promise<void> {
  const { step, check, api } = w;
  const kept = process.env["LOOK_OUT"];
  if (kept === undefined) throw new Error("LOOK_OUT");
  mkdirSync(kept, { recursive: true });
  let repo: string | undefined;
  const list = async (
    path: string,
    of: string,
  ): Promise<Record<string, unknown>[]> =>
    arr(obj((await api("GET", path)).body)[of]).map((r) => obj(r));
  const put = async (path: string, text: string): Promise<void> => {
    const { status } = await api(
      "PUT",
      `/repos/${String(repo)}/contents/${path}`,
      {
        message: `Add ${path}`,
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
    step("makes a repository with a release");
    const me = str(obj((await api("GET", "/user")).body)["login"], "a login");
    const name = `walk-uploads-${Date.now().toString(36)}`;
    const made = await api("POST", "/user/repos", {
      name,
      private: true,
      auto_init: true,
    });
    check("the repository is made", made.status === 201, made.status);
    repo = `${me}/${name}`;
    await put("upload.sh", UPLOAD);
    const release = await api("POST", `/repos/${repo}/releases`, {
      tag_name: "v1",
    });
    check("the release is made", release.status === 201, release.status);
    const releaseId = String(obj(release.body)["id"]);

    step(`${String(JOBS)} jobs upload together`);
    await put(
      ".github/workflows/uploads.yml",
      workflow(releaseId, Math.floor(Date.now() / 1000) + GATHER_S),
    );
    let jobs: Record<string, unknown>[] = [];
    let alone: number | undefined;
    for (const end = Date.now() + 18 * 60_000; Date.now() < end;) {
      await sleep(5000);
      if (existsSync(join(kept, "STOP"))) {
        console.log("told to stop");
        break;
      }
      const run = (
        await list(`/repos/${repo}/actions/runs`, "workflow_runs")
      )[0];
      if (run === undefined) continue;
      jobs = await list(
        `/repos/${repo}/actions/runs/${String(run["id"])}/jobs?per_page=100`,
        "jobs",
      );
      const waiting = jobs.filter((j) => j["status"] === "queued").length;
      const done = jobs.filter((j) => j["status"] === "completed").length;
      if (done === JOBS) break;
      if (jobs.length < JOBS || waiting + done < JOBS) alone = undefined;
      else alone ??= Date.now();
      if (alone !== undefined && Date.now() - alone >= ALONE_MS) break;
    }
    const rows = [];
    for (const job of jobs) {
      const id = String(job["id"]);
      const log = await logOf(id).catch(
        (e: unknown) => `no log: ${e instanceof Error ? e.name : "unknown"}`,
      );
      writeFileSync(join(kept, `upload-${id}.txt`), log);
      const of = (what: string): string | undefined =>
        new RegExp(`Z ${what}: (.*)`).exec(log)?.[1];
      rows.push({
        job: String(job["name"]),
        asked: Number(of("asked")),
        http: of("http"),
        sent: Number(of("sent")),
        took: Number(of("took")),
        back: of("back"),
        said: of("said"),
        gh: of("gh release"),
      });
    }
    const asked = rows.filter((r) => Number.isFinite(r.asked));
    const first = Math.min(...asked.map((r) => r.asked));
    if (asked.length > 0)
      console.log(`first sent at ${new Date(first * 1000).toISOString()}`);
    console.table(
      rows.map((r) => ({
        ...r,
        asked: Number.isFinite(r.asked)
          ? Math.round((r.asked - first) * 10) / 10
          : "no machine, or never sent",
      })),
    );
    check(
      "gh release create attaches a file with the job's own token",
      rows.some((r) => r.gh !== undefined),
    );
    const whole = asked.filter((r) => r.back === "the same");
    check(
      "every job that sent its file got the same one back",
      asked.length > 0 && whole.length === asked.length,
      `${String(whole.length)} of ${String(asked.length)} that sent, ${String(JOBS - asked.length)} never did`,
    );
    const left = await api(
      "GET",
      `/repos/${repo}/releases/${releaseId}/assets?per_page=100`,
    );
    const states = arr(left.body).map((a) => String(obj(a)["state"]));
    check(
      "no half-stored file is left on the release",
      states.length === whole.length && states.every((s) => s === "uploaded"),
      states.filter((s) => s !== "uploaded").length,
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
