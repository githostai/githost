#!/usr/bin/env node
// `node scripts/seed-lists.ts <workdir>`: after scripts/seed-system.ts (its <workdir>/seed.json), make
// lists longer than a page, to see paging, "N more" rows and bounded counts work (docs/contributing/
// ui.md "Long lists"). BASE as seed-system's. Idempotent enough to run twice
// (creations that exist already are skipped). What it makes, each past the page that shows it:
// - the org `routing`: 130 more members (agents it owns), 60 teams, the first team with 120 members;
// - routing/crowd: a repository with 120 direct collaborators;
// - geo/atlas: 130 labels, 250 comments on an issue, a pull request of 230 commits (branch lists/long)
//   with 130 check runs on its head.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
// ONLY=org,labels,comments,collaborators,commits,checks: just those parts (to add one to a host seeded before it existed).
const ONLY = process.env.ONLY?.split(",");
const want = (part: string) => ONLY === undefined || ONLY.includes(part);
const work = process.argv[2];
if (work === undefined) {
  console.error("usage: node scripts/seed-lists.ts <workdir>");
  process.exit(2);
}
const seed = JSON.parse(readFileSync(join(work, "seed.json"), "utf8")) as {
  human: string;
  token: string;
  issues: { diacritics: number };
};

/** Calls refused for anything but what's there already: any, and the lists aren't as long as they say. */
let refused = 0;

async function api(
  method: string,
  path: string,
  body?: unknown,
  token = seed.token,
): Promise<{ status: number; json: unknown }> {
  const send = () =>
    fetch(`${BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? null : JSON.stringify(body),
    });
  // Too many calls in a few seconds: wait as told, and go on.
  let res = await send();
  for (let tries = 0; res.status === 429 && tries < 5; tries++) {
    await res.body?.cancel();
    const wait = Math.min(Number(res.headers.get("retry-after") ?? "5"), 60);
    await new Promise((done) => setTimeout(done, wait * 1000));
    res = await send();
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = text;
  }
  if (res.status >= 400 && res.status !== 409 && res.status !== 422) {
    refused++;
    console.warn(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  }
  return { status: res.status, json };
}

/** Run `n` calls `width` at a time. */
async function each(
  n: number,
  width: number,
  f: (i: number) => Promise<unknown>,
) {
  for (let i = 0; i < n; i += width)
    await Promise.all(
      Array.from({ length: Math.min(width, n - i) }, (_, k) => f(i + k)),
    );
}

const pad = (i: number) => String(i).padStart(3, "0");

/** One of the organization's agents, as a path segment: its login is `routing/crew-000`. */
const crew = (i: number) => encodeURIComponent(`routing/crew-${pad(i)}`);
const ATLAS = "/api/v3/repos/geo/atlas";

// These are over a thousand writes by one person, and an account may make 80 a minute and 500 an hour
// (docs/api/rate-limits.md). The seed's person is the site's administrator: they lift their own caps for this, and
// put the defaults back at the end, whatever happened.
const caps = (rate_limit: Readonly<Record<string, number>> | null) =>
  api("PATCH", `/api/v3/admin/users/${seed.human}/rate_limit`, { rate_limit });

async function makeLists(): Promise<void> {
  // ---- the org: members, teams, a big team
  if (want("org")) {
    await each(130, 8, async (i) => {
      await api("POST", "/api/v3/orgs/routing/agents", {
        name: `crew-${pad(i)}`,
        display_name: `Crew ${i}`,
      });
      await api("PUT", `/api/v3/orgs/routing/memberships/${crew(i)}`, {
        role: "member",
      });
    });
    await each(60, 8, (i) =>
      api("POST", "/api/v3/orgs/routing/teams", { name: `squad-${pad(i)}` }),
    );
    await each(120, 8, (i) =>
      api(
        "PUT",
        `/api/v3/orgs/routing/teams/squad-000/memberships/${crew(i)}`,
        {},
      ),
    );
  }

  // ---- atlas: labels and a long conversation
  if (want("labels"))
    await each(130, 8, (i) =>
      api("POST", `${ATLAS}/labels`, {
        name: `area-${pad(i)}`,
        color: ["d73a4a", "0e8a16", "1d76db", "fbca04", "5319e7"][i % 5],
      }),
    );
  if (want("comments"))
    await each(250, 4, (i) =>
      api("POST", `${ATLAS}/issues/${seed.issues.diacritics}/comments`, {
        body: `Note ${i + 1} on the long conversation.`,
      }),
    );
  // ---- crowd: a repository with 120 direct collaborators (the org's agents, made above)
  if (want("collaborators")) {
    await api("POST", "/api/v3/orgs/routing/repos", {
      name: "crowd",
      private: true,
    });
    await each(120, 8, (i) =>
      api("PUT", `/api/v3/repos/routing/crowd/collaborators/${crew(i)}`, {
        permission: "push",
      }),
    );
  }

  // ---- atlas: a pull request of 230 commits
  if (want("commits")) {
    const dir = mkdtempSync(join(tmpdir(), "seed-lists-"));
    const remote = `${BASE.replace("://", `://${seed.human}:${seed.token}@`)}/geo/atlas.git`;
    const git = (...a: string[]) =>
      execFileSync("git", ["-C", dir, ...a], {
        stdio: ["ignore", "pipe", "inherit"],
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: seed.human,
          GIT_AUTHOR_EMAIL: `${seed.human}@example.com`,
          GIT_COMMITTER_NAME: seed.human,
          GIT_COMMITTER_EMAIL: `${seed.human}@example.com`,
        },
      });
    execFileSync("git", ["clone", "-q", remote, dir]);
    git("checkout", "-q", "-b", "lists/long");
    for (let i = 1; i <= 230; i++)
      git(
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        `Step ${i} of the long branch`,
      );
    git("push", "-q", "origin", "lists/long");
    await api("POST", `${ATLAS}/pulls`, {
      title: "A long branch: 230 commits",
      head: "lists/long",
      base: "main",
      body: "To see a long Commits tab.",
    });
  }
  // ---- atlas: 130 check runs on the long branch's head, a few failing and running
  if (want("checks")) {
    const branch = (await api("GET", `${ATLAS}/branches/lists%2Flong`))
      .json as {
      commit?: { sha: string };
    } | null;
    const sha = branch?.commit?.sha;
    if (sha === undefined)
      console.warn("checks: no branch lists/long; seed commits first");
    else
      await each(130, 10, (i) =>
        api("POST", `${ATLAS}/check-runs`, {
          name: `suite-${pad(i)}`,
          head_sha: sha,
          status: i % 41 === 7 ? "in_progress" : "completed",
          ...(i % 41 === 7
            ? {}
            : { conclusion: i % 50 === 3 ? "failure" : "success" }),
          output: {
            title: i % 50 === 3 ? "2 tests failed" : "All passed",
            summary: "",
          },
        }),
      );
  }
}

await caps({
  core: 100_000,
  graphql: 100_000,
  writes_per_minute: 100_000,
  writes_per_hour: 100_000,
});
try {
  await makeLists();
} finally {
  await caps(null);
}
if (refused > 0) {
  console.error(`${refused} calls were refused, so some lists are short`);
  process.exit(1);
}
console.log("seeded long lists");
