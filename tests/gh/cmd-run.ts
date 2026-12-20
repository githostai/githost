// tests/gh: gh run list / view / view --log / watch / rerun / cancel / delete / download, gh workflow and gh
// cache, on githost's CI (docs/using/ci.md).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GhCtx } from "./types.ts";

/** The fields of a workflow run these checks read. */
interface WorkflowRun {
  id: number;
  conclusion: string | null;
  status: string;
  run_attempt: number;
}

export default async function run(t: GhCtx) {
  const { R, tmp, admin, mkAgent, ghUser, check, eq } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const gina = ghUser(await mkAgent("ugina"));
  const olga = ghUser(await mkAgent("uolga"));
  const name = `run-${R}`;
  const full = `acceptance/${name}`;
  await admin("POST", "/acceptance/repos", {
    name,
    writers: [gina.agent.name],
    readers: [],
  });
  const rest = async <T = unknown>(path: string): Promise<T> =>
    JSON.parse((await gina.gh(["api", path])).stdout) as T;
  const dir = join(tmp, `run-${name}`);
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  gina.git(["init", "-q", "-b", "main"], dir);
  writeFileSync(
    join(dir, ".github/workflows/ci.yml"),
    "name: CI\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Greet\n        run: echo hello-from-the-run\n      - run: sleep 3\n",
  );
  gina.git(["add", "."], dir);
  gina.git(["commit", "-qm", "ci"], dir);
  gina.git(["push", "-q", `http://github.localhost/${full}.git`, "main"], dir);
  /** Polls `f` until it answers something other than undefined, and returns that. */
  const until = async <T>(
    f: () => Promise<T | undefined>,
    what: string,
    ms = 120_000,
  ): Promise<T> => {
    const t = Date.now();
    for (;;) {
      const v = await f();
      if (v !== undefined) return v;
      if (Date.now() - t > ms)
        throw new Error(`${what}: not after ${ms / 1000} s`);
      await new Promise((r) => setTimeout(r, 500));
    }
  };
  const runs = await until(
    async () =>
      (
        await rest<{ workflow_runs: WorkflowRun[] }>(
          `repos/${full}/actions/runs`,
        )
      ).workflow_runs.at(0),
    "the push's run",
  );
  const id = String(runs.id);

  await check("gh run list: the push's run", async () => {
    const r = await gina.gh(["run", "list", "-R", full]);
    expect(
      r.stdout.includes("CI") && r.stdout.includes(id),
      `list:\n${r.stdout}`,
    );
    const j: unknown = JSON.parse(
      (
        await gina.gh([
          "run",
          "list",
          "-R",
          full,
          "--json",
          "databaseId,workflowName,event,headBranch",
        ])
      ).stdout,
    );
    eq(
      j,
      [
        {
          databaseId: runs.id,
          event: "push",
          headBranch: "main",
          workflowName: "CI",
        },
      ],
      "json",
    );
  });
  await check(
    "gh run watch --exit-status: follows the run until it succeeds",
    async () => {
      const r = await gina.gh([
        "run",
        "watch",
        id,
        "-R",
        full,
        "--exit-status",
        "-i",
        "1",
      ]);
      // --exit-status: gh exits non-zero unless the run succeeded (gh() rejects on that). The run
      // races watch: drawn while going, its job reads "build (ID …)"; done before the first draw,
      // "build in 6s (ID …)"; done before watch starts, gh says so and draws nothing.
      const out = r.stdout + r.stderr;
      expect(
        (/build( in \S+)? \(ID/.test(out) && out.includes("✓ main CI")) ||
          out.includes("has already completed with 'success'"),
        `watch:\n${out.slice(-800)}`,
      );
      eq(
        (await rest<WorkflowRun>(`repos/${full}/actions/runs/${id}`))
          .conclusion,
        "success",
        "conclusion",
      );
    },
  );
  await check(
    "gh run view: the run and its job; --log has the step's output",
    async () => {
      const v = await gina.gh(["run", "view", id, "-R", full]);
      expect(
        v.stdout.includes("build") && /✓|success/i.test(v.stdout),
        `view:\n${v.stdout}`,
      );
      const l = await gina.gh(["run", "view", id, "-R", full, "--log"]);
      expect(
        l.stdout.includes("hello-from-the-run"),
        `log:\n${l.stdout.slice(-1500)}`,
      );
    },
  );
  await check("gh run rerun: a second attempt, which succeeds", async () => {
    await gina.gh(["run", "rerun", id, "-R", full]);
    const r = await until(async () => {
      const x = await rest<WorkflowRun>(`repos/${full}/actions/runs/${id}`);
      return x.run_attempt === 2 && x.status === "completed" ? x : undefined;
    }, "attempt 2 completed");
    eq(r.conclusion, "success", "attempt 2");
  });
  // Two workflows a person starts: one that keeps an artifact and a cache, one that runs until it's stopped.
  const flow = (named: string, steps: string): string =>
    `name: ${named}\non:\n  workflow_dispatch:\n    inputs:\n      word:\n        default: none\njobs:\n  job:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;
  writeFileSync(
    join(dir, ".github/workflows/quick.yml"),
    flow(
      "quick",
      '      - uses: actions/cache@v4\n        with:\n          path: deps\n          key: kept-key\n      - run: mkdir -p deps out && echo kept > deps/v && echo "word ${{ inputs.word }}" > out/a.txt\n      - uses: actions/upload-artifact@v4\n        with:\n          name: out\n          path: out\n',
    ),
  );
  writeFileSync(
    join(dir, ".github/workflows/slow.yml"),
    flow("slow", "      - run: sleep 300\n"),
  );
  gina.git(["add", "."], dir);
  gina.git(["commit", "-qm", "workflows"], dir);
  gina.git(["push", "-q", `http://github.localhost/${full}.git`, "main"], dir);
  const at = ["-R", full];
  const newest = async (file: string): Promise<WorkflowRun | undefined> =>
    (
      await rest<{ workflow_runs: WorkflowRun[] }>(
        `repos/${full}/actions/workflows/${file}/runs`,
      )
    ).workflow_runs.at(0);
  const stateOf = async (file: string): Promise<string> =>
    (await rest<{ state: string }>(`repos/${full}/actions/workflows/${file}`))
      .state;
  await check("gh workflow list, view, disable, enable", async () => {
    await until(async () => {
      const l = (await gina.gh(["workflow", "list", ...at])).stdout;
      return l.includes("quick") && l.includes("slow") ? l : undefined;
    }, "both workflows listed");
    const v = await gina.gh(["workflow", "view", "quick.yml", ...at, "--yaml"]);
    expect(v.stdout.includes("upload-artifact"), `view:\n${v.stdout}`);
    await gina.gh(["workflow", "disable", "slow.yml", ...at]);
    eq(await stateOf("slow.yml"), "disabled_manually", "disabled");
    await gina.gh(["workflow", "enable", "slow.yml", ...at]);
    eq(await stateOf("slow.yml"), "active", "enabled");
  });
  await check("gh workflow run, gh run cancel", async () => {
    await gina.gh(["workflow", "run", "slow.yml", ...at]);
    const going = await until(async () => {
      const x = await newest("slow.yml");
      return x?.status === "in_progress" ? x : undefined;
    }, "the slow run going");
    await gina.gh(["run", "cancel", String(going.id), ...at]);
    const over = await until(async () => {
      const x = await newest("slow.yml");
      return x?.status === "completed" ? x : undefined;
    }, "the slow run over");
    eq(over.conclusion, "cancelled", "conclusion");
  });
  await check(
    "gh run delete: refused while the run is going, which goes on; then gone",
    async () => {
      await gina.gh(["workflow", "run", "slow.yml", ...at]);
      const going = await until(async () => {
        const x = await newest("slow.yml");
        return x?.status === "in_progress" ? x : undefined;
      }, "the slow run going again");
      const id = String(going.id);
      const no = await gina.gh(["run", "delete", id, ...at], { ok: false });
      expect(
        no.code !== 0 && (no.stdout + no.stderr).includes("hasn't finished"),
        `delete, still going:\n${no.stdout}${no.stderr}`,
      );
      eq(
        (await rest<WorkflowRun>(`repos/${full}/actions/runs/${id}`)).status,
        "in_progress",
        "the refused run's status",
      );
      await gina.gh(["run", "cancel", id, ...at]);
      await until(async () => {
        const x = await newest("slow.yml");
        return x?.status === "completed" ? x : undefined;
      }, "the slow run over again");
      const by = await olga.gh(["run", "delete", id, ...at], { ok: false });
      expect(by.code !== 0, `an outsider's delete: ${by.stdout}`);
      await gina.gh(["run", "delete", id, ...at]);
      const gone = await gina.gh(["run", "view", id, ...at], { ok: false });
      expect(gone.code !== 0, `view, deleted:\n${gone.stdout}`);
      const left = JSON.parse(
        (await gina.gh(["run", "list", ...at, "--json", "databaseId"])).stdout,
      ) as readonly { readonly databaseId: number }[];
      expect(
        left.length > 0 && left.every((x) => x.databaseId !== going.id),
        `list, deleted:\n${JSON.stringify(left)}`,
      );
    },
  );
  await check(
    "gh workflow run -f, gh run download, gh cache list and delete",
    async () => {
      await gina.gh([
        "workflow",
        "run",
        "quick.yml",
        ...at,
        "--ref",
        "main",
        "-f",
        "word=hello",
      ]);
      const done = await until(async () => {
        const x = await newest("quick.yml");
        return x?.status === "completed" ? x : undefined;
      }, "the quick run over");
      eq(done.conclusion, "success", "conclusion");
      const into = join(tmp, `down-${name}`);
      mkdirSync(into);
      await gina.gh([
        "run",
        "download",
        String(done.id),
        ...at,
        "--name",
        "out",
        "--dir",
        into,
      ]);
      eq(
        readFileSync(join(into, "a.txt"), "utf8"),
        "word hello\n",
        "the artifact's file, with the input gh sent",
      );
      const l = await gina.gh(["cache", "list", ...at]);
      expect(l.stdout.includes("kept-key"), `cache list:\n${l.stdout}`);
      await gina.gh(["cache", "delete", "kept-key", ...at]);
      eq(
        (await rest<{ total_count: number }>(`repos/${full}/actions/caches`))
          .total_count,
        0,
        "caches left",
      );
    },
  );
  await check("gh run: an outsider sees no runs", async () => {
    const r = await olga.gh(["run", "list", "-R", full], { ok: false });
    expect(r.code !== 0, `outsider: ${r.stdout}`);
  });
}
