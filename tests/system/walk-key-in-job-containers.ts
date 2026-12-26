// A walk, not a test: a workflow's jobs use a saved key from containers of their own, on a deployed githost
// (githost#598). The key is made up, and its service only answers what it was sent. The key's record says which calls
// went through githost's key door.
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> tests/system/walk-key-in-job-containers.ts
//
// - `machine` has no container: what the others are compared with.
// - `nested` starts a container itself and gives it the machine's certificates, so it shows whether a call from inside
//   one reaches the key door at all.
// - `rocky` keeps its certificates in another place than Ubuntu, and `bare` has none until a step installs them.
// - `action` runs in Docker, from its own Dockerfile.
// - `readonly` can't be given the certificate: other calls work there, and its log says why the key's don't.
//
// It makes a private repository, and deletes it at the end with the key.
import { setTimeout as sleep } from "node:timers/promises";
import type { LiveWalk } from "../../scripts/live.ts";
import { arr, obj, str } from "../api/types.ts";

export const minutes = 25;

const HOST = "postman-echo.com";
const KEY = "WALK_KEY";
const CALLS = [
  "#!/bin/sh",
  "ask() { curl -sS -m 30 -o /dev/null -w '%{http_code}' \"$@\" || true; }",
  `echo "the key's host: $(ask -H "Authorization: Bearer $${KEY}" https://${HOST}/get)"`,
  'echo "another host: $(ask https://example.com/)"',
  "",
].join("\n");

interface Job {
  readonly name: string;
  readonly container?: string | undefined;
  /** Its one step beside the checkout, as YAML. */
  readonly does: string;
}
const JOBS: readonly Job[] = [
  { name: "machine", does: "run: sh calls.sh" },
  {
    name: "nested",
    does: `run: docker run --rm -e ${KEY} -v "$PWD:/w" -v /etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro alpine:3.22 sh -c 'apk add -q curl && sh /w/calls.sh'`,
  },
  {
    name: "rocky",
    container: "rockylinux:9-minimal",
    does: "run: sh calls.sh",
  },
  {
    name: "bare",
    container: "debian:12-slim",
    does: "run: apt-get update -q && apt-get install -qy ca-certificates curl && sh calls.sh",
  },
  { name: "action", does: "uses: ./action" },
  {
    name: "readonly",
    container: "{ image: 'rockylinux:9-minimal', options: --read-only }",
    does: "run: sh calls.sh",
  },
];
const WORKFLOW = [
  "on: push",
  "jobs:",
  ...JOBS.flatMap((j) => [
    `  ${j.name}:`,
    "    runs-on: ubuntu-latest",
    ...(j.container === undefined ? [] : [`    container: ${j.container}`]),
    "    env:",
    `      ${KEY}: \${{ secrets.${KEY} }}`,
    "    steps:",
    "      - uses: actions/checkout@v4",
    `      - ${j.does}`,
  ]),
  "",
].join("\n");
const FILES: Readonly<Record<string, string>> = {
  "calls.sh": CALLS,
  "action/calls.sh": CALLS,
  "action/action.yml": "runs: { using: docker, image: Dockerfile }\n",
  "action/Dockerfile":
    'FROM alpine:3.22\nRUN apk add -q curl\nCOPY calls.sh /\nENTRYPOINT ["sh", "/calls.sh"]\n',
  // Last, since it's what starts the run.
  ".github/workflows/calls.yml": WORKFLOW,
};

export default async function walk(w: LiveWalk): Promise<void> {
  const { step, check, api } = w;
  const name = `walk-key-${Date.now().toString(36)}`;
  let repo: string | undefined;
  const list = async (
    path: string,
    of: string,
  ): Promise<Record<string, unknown>[]> =>
    arr(obj((await api("GET", path)).body)[of]).map((r) => obj(r));
  try {
    step("makes a repository with a key for its workflows");
    const me = str(obj((await api("GET", "/user")).body)["login"], "a login");
    const made = await api("POST", "/user/repos", {
      name,
      private: true,
      auto_init: true,
    });
    check("the repository is made", made.status === 201, made.status);
    repo = `${me}/${name}`;
    // githost's own routes are beside /api/v3.
    const key = `/../repos/${repo}/keys/${KEY}`;
    const saved = await api("PUT", key, {
      value: `made-up-${crypto.randomUUID()}`,
      about: "A trial, with no service behind it",
      where: {
        hosts: [HOST],
        headers: [{ header: "authorization", how: "bearer" }],
        calls: null,
      },
      workflows: true,
    });
    check("the key is saved", saved.status === 201, saved);
    for (const [path, text] of Object.entries(FILES)) {
      const put = await api("PUT", `/repos/${repo}/contents/${path}`, {
        message: `Add ${path}`,
        content: Buffer.from(text).toString("base64"),
      });
      check(`${path} is there`, put.status === 201, put.status);
    }

    step("waits for its jobs");
    let jobs: Record<string, unknown>[] = [];
    for (const end = Date.now() + 15 * 60_000; Date.now() < end;) {
      await sleep(10_000);
      const [run] = await list(`/repos/${repo}/actions/runs`, "workflow_runs");
      if (run === undefined) continue;
      const id = String(run["id"]);
      jobs = await list(`/repos/${repo}/actions/runs/${id}/jobs`, "jobs");
      if (
        jobs.length === JOBS.length &&
        jobs.every((j) => j["status"] === "completed")
      )
        break;
    }

    step("reads what each said");
    for (const { name } of JOBS) {
      const job = jobs.find((j) => j["name"] === name);
      let log = "";
      for (let after = 0, more = job !== undefined; more;) {
        const id = String(job?.["id"]);
        const part = obj(
          (
            await api(
              "GET",
              `/repos/${repo}/actions/jobs/${id}/logs/live?after=${String(after)}`,
            )
          ).body,
        );
        log += String(part["text"]);
        const next = Number(part["next"]);
        more = next > after;
        after = next;
      }
      const code = (what: string): string | undefined =>
        new RegExp(`${what}: (\\d+)`).exec(log)?.[1];
      const other = code("another host");
      const its = code("the key's host");
      const says = /##\[warning\]githost couldn't.*/.exec(log)?.[0];
      check(`${name}: another host answers`, other === "200", other);
      if (name === "readonly")
        check(
          "readonly: the key's calls fail, and its log says so",
          its === "000" && says !== undefined,
          { its, says },
        );
      else check(`${name}: the key's host answers`, its === "200", its);
      if (other !== "200" || its !== "200") console.log(log.slice(-1200));
    }

    step("reads the key's record");
    const { body } = await api("GET", `${key}/uses`);
    console.log(JSON.stringify(body, null, 1));
  } finally {
    step("clears up");
    if (repo !== undefined) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
  }
}
