// Taking an agent off a computer that agents it started are still on (githost#1037), on a deployed githost:
//
//   GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-taking-off-live.ts
//
// The computer is this script, answering as githostd does, so no agent really runs and nothing is spent. It adds one and
// four agents, each named walk-off-…, to the account it walks as, and removes and revokes them at the end.
// scripts/walk-taking-off.ts is the same on a githost of look.ts's own.
import { joinComputer } from "../tests/runner/join.ts";
import type { LiveWalk } from "./live.ts";

const TAG = `walk-off-${Date.now().toString(36)}`;
const [LEAD, TIDES, CHARTS, NAMES] = [
  `${TAG}-lead`,
  `${TAG}-tides`,
  `${TAG}-charts`,
  `${TAG}-names`,
];

const field = (v: unknown, k: string): unknown => Reflect.get(Object(v), k);

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, context, base, step, check, api, shot } = w;
  page.setDefaultTimeout(30_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = Number(
          await page.evaluate(
            "document.documentElement.scrollWidth - innerWidth",
          ),
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const call = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly body: unknown }> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    return { status: r.status, body: text === "" ? null : JSON.parse(text) };
  };

  step("whose account it is");
  const login = String(field((await api("GET", "/user")).body, "login"));
  const session = (await context.cookies(base)).find((c) =>
    /^(?:__Host-)?githost_session$/.test(c.name),
  )?.value;
  if (session === undefined) throw new Error("no session");

  let computer: { readonly id: string; readonly token: string } | undefined;
  const agents: string[] = [];
  try {
    step("adds a computer");
    computer = await joinComputer(base, { session, name: TAG, capacity: 4 });
    const { id, token } = computer;
    const said = (path: string, body: unknown) =>
      call("POST", `/api/runner${path}`, token, body);
    /** What githostd says as it comes up: with nothing on it yet, so it's never sent again once agents are. */
    const up = await said("/report", {
      sessions: [],
      folders: [],
      disk_free: 182_400_000_000,
      budgets: true,
    });
    check("the computer reports", up.status < 300, up.status);

    /** An agent made by the account, or by an agent with its own token; and its token. */
    const make = async (name: string, by?: string): Promise<string> => {
      const body = { name, token: true };
      const made =
        by === undefined
          ? await api("POST", "/user/agents", body)
          : await call("POST", "/api/v3/user/agents", by, body);
      check("an agent is made", made.status === 201, made.status);
      if (made.status === 201) agents.push(name);
      return String(field(made.body, "token"));
    };
    /** Started on the computer, its start answered as githostd answers one. */
    const start = async (name: string, by?: string): Promise<void> => {
      const path = `/users/${login}/${name}/sessions`;
      const body = { runner: id, message: "Tidy the docs' headings." };
      const started =
        by === undefined
          ? await api("POST", path, body)
          : await call("POST", `/api/v3${path}`, by, body);
      check(`${name} starts`, started.status < 300, started.status);
      for (let tries = 0; tries < 20; tries++) {
        const job = field((await said("/jobs/take", { wait: 0 })).body, "job");
        if (job !== null && job !== undefined) {
          await said(`/jobs/${String(field(job, "id"))}/ack`, {
            ok: true,
            native_id: crypto.randomUUID(),
            workdir: `/srv/githostd/agents/${name}`,
          });
          return;
        }
        await page.waitForTimeout(1000);
      }
      check(`the computer takes ${name}'s start`, false);
    };

    step("lets the lead start agents there");
    const lead = await make(LEAD);
    const here = `${base}/settings/runners/${id}`;
    await page.goto(here);
    await page.getByLabel("Person or agent").fill(`${login}/${LEAD}`);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await page.waitForURL(/done=/);

    step(
      "the lead starts two there, one of those starts another, and the account starts the lead",
    );
    const tides = await make(TIDES, lead);
    await make(CHARTS, lead);
    await start(TIDES, lead);
    await start(CHARTS, lead);
    await make(NAMES, tides);
    await page.waitForTimeout(3000);
    await start(NAMES, tides);
    await start(LEAD);
    await page.waitForTimeout(5000);

    step("asks before taking the lead off");
    await page.goto(here);
    await page
      .getByRole("link", { name: `Remove ${login}/${LEAD}`, exact: true })
      .click();
    await page.waitForLoadState("load");
    const asked = await main();
    check(
      "it names the three there because of the lead",
      /The 3 agents that \S+ started are still here:/.test(asked) &&
        [TIDES, CHARTS, NAMES].every((n) => asked.includes(n)),
    );
    check(
      "it says the lead is there itself, and leaves nobody unknown",
      asked.includes("It's at work here itself") &&
        !asked.includes("doesn't know who started"),
    );
    await four("off-asked");

    step("takes it off and stops those three");
    const from = Date.now();
    await page.getByRole("button", { name: /and stop those 3$/ }).click();
    await page.waitForURL(/done=/);
    console.log(`time to the answer: ${String(Date.now() - from)} ms`);
    const after = await main();
    check(
      "it says the lead is still at work there",
      after.includes("is off the list. It's still at work here"),
    );
    check(
      "it says the three were asked to stop",
      after.includes("The 3 agents it started were asked to stop"),
    );
    await four("off-after");
    const row = (name: string): Promise<string> =>
      page.getByRole("listitem").filter({ hasText: name }).first().innerText();
    for (const name of [TIDES, CHARTS, NAMES])
      check(`${name} is stopping`, /Stopping/.test(await row(name)));
    check("the lead isn't stopping", !/Stopping/.test(await row(LEAD)));
  } finally {
    step("removes the computer and revokes the agents");
    if (computer !== undefined) {
      const gone = await api("DELETE", `/user/runners/${computer.id}`);
      check("the computer is removed", gone.status === 204, gone.status);
    }
    for (const name of agents.toReversed()) {
      const gone = await api(
        "DELETE",
        `/user/agents/${encodeURIComponent(`${login}/${name}`)}`,
      );
      check(`${name} is revoked`, gone.status < 300, gone.status);
    }
  }
}
