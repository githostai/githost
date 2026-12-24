// An agent that hears nothing, whose restart its computer refuses since the old session is still running (githost#981):
// the restart page says it isn't back, and the agent's own page says it hears nothing, not that its session ended.
//
//   node scripts/look.ts --walk scripts/walk-restart-failed.ts
import type { Walk } from "./look.ts";

/** Four minutes before it reads as hearing nothing, and two restarts. */
export const minutes = 20;

const LOGIN = "harbor/routes-tests";
const SHORT = "routes-tests";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const its = seed.sessions[SHORT];
  const runner = seed.runner?.token;
  if (its === undefined || runner === undefined)
    throw new Error("the seed made no computer, or no session of its");
  const post = async (
    path: string,
    body: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(`${base}/api/runner${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${runner}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`POST ${path}: ${String(r.status)} ${text}`);
    return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  };
  const REFUSED = [
    `session ${its} of ${LOGIN} is still running: claude stop exited 1`,
    // Claude Code's background service hung (githost#1014).
    "Claude Code has stopped answering on the agent's computer, so no agent can start there. Restart that computer, then start the agent again. (Claude Code said: Couldn't reach the background service (background service exited before it became reachable (exit code 1, nothing on stderr) and no other background service answered within 45s) — run 'claude daemon status')",
  ].map((error) => ({ ok: false, error, cause: "start-failed" }));
  // From githost-runner 0.9.2 the old session has ended by then, so the agent is left with none.
  const ENDED = {
    ok: false,
    error:
      "it couldn't go on with its conversation, which is kept for its next start: Claude Code has stopped answering on this computer, so no agent can start there. Restart the computer, then start the agent again. (Claude Code said: Starting background service\u2026 / Couldn't reach the background service",
    cause: "start-failed",
    ended: { ok: true, kept: [] },
  };
  const says = (): Promise<string> =>
    page.evaluate<string>(
      "(document.querySelector('main') ?? document.body).innerText.replace(/\\s+/g, ' ').slice(0, 1500)",
    );
  const four = async (name: string, path: string): Promise<string> => {
    let first = "";
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + path);
        if (first === "") first = await says();
        const wide = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        await shot(`${name}-${String(width)}-${colorScheme}`);
      }
    console.log(`${name} says: ${first}`);
    return first;
  };

  const restart = page.getByRole("button", {
    name: /^Restart( routes-tests)?$/,
  });
  const over = new AbortController();
  const jobs: string[] = [];
  let refused = 0;
  const answering = (async () => {
    while (!over.signal.aborted) {
      const { job } = (await post("/jobs/take", { wait: 0 })) as {
        job?: { id: number; kind: string; session?: string } | null;
      };
      if (job == null) {
        await new Promise((d) => setTimeout(d, 500));
        continue;
      }
      jobs.push(`${job.kind} ${String(job.session)}`);
      // A restart ends the old session and starts another, in one job.
      const restarts = job.kind === "fresh";
      await post(
        `/jobs/${String(job.id)}/ack`,
        restarts ? (REFUSED[refused] ?? ENDED) : { ok: true, kept: [] },
      );
      if (restarts) refused++;
    }
  })();
  try {
    // It reads as hearing nothing once its message has waited four minutes untaken, on a computer that's online
    // (githost#926), which its asking for jobs says.
    await page.goto(`${base}/agents/${LOGIN}`);
    for (let left = 130; left > 0 && (await restart.count()) === 0; left--) {
      await page.waitForTimeout(3000);
      await page.reload();
    }
    check("its page offers a restart", (await restart.count()) > 0);
    await four("before", `/agents/${LOGIN}`);

    await restart.first().click();
    const at = Date.now();
    const path = `/agents/restarted?agent=${LOGIN}&since=${String(at)}`;
    await page.goto(base + path);
    console.log(`just after the press: ${await says()}`);
    await shot("just-after-390-dark");
    for (let left = 60; left > 0 && refused === 0; left--)
      await page.waitForTimeout(1000);
    check("its computer refused the restart", refused > 0, jobs);
    await page.waitForTimeout(12_000);
    const after = await four("restarted", path);
    check(
      "the restart page doesn't say it's running again",
      !/running again/i.test(after) && after.includes("Not back"),
      after,
    );
    check(
      "the restart page says why, and what to do",
      after.includes("couldn't stop its current session") &&
        after.includes("restart the computer studio first"),
      after,
    );
    const own = await four("page", `/agents/${LOGIN}`);
    check(
      "its page doesn't say its session ended",
      !own.includes("Session ended"),
      own,
    );
    check(
      "its page says why the restart failed",
      own.includes("couldn't stop its current session"),
      own,
    );
    check("its page still offers a restart", (await restart.count()) > 0);
    await four("sessions", `/agents/${LOGIN}?tab=sessions`);

    // Restarted once more, it fails for something the computer's own words say how to put right.
    await page.goto(`${base}/agents/${LOGIN}`);
    await restart.first().click();
    const again = `/agents/restarted?agent=${LOGIN}&since=${String(Date.now())}`;
    for (let left = 60; left > 0 && refused < 2; left--)
      await page.waitForTimeout(1000);
    await page.waitForTimeout(12_000);
    for (const [name, at] of [
      ["restarted-hung", again],
      ["page-hung", `/agents/${LOGIN}`],
    ] as const) {
      const said = await four(name, at);
      check(
        `${name} says the computer's words, and not Claude Code's own`,
        said.includes(
          "Restart the computer studio, then start the agent again.",
        ) &&
          said.includes("The restart on studio failed") &&
          !said.includes("background service"),
        said,
      );
    }

    // The old session goes on, so it's still the one that hears what's written to its agent (githost#1018).
    const { token } = (await post(`/sessions/${its}/token`, {})) as {
      token: string;
    };
    const take = async (): Promise<string> => {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "take_delivery", arguments: { wait: 10 } },
        }),
      });
      return `${String(r.status)} ${await r.text()}`;
    };
    const WORDS = "Are you still there after the restart?";
    const sent = await fetch(`${base}/api/v3/users/${LOGIN}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: WORDS }),
    });
    check("mara writes to it after the restart failed", sent.ok, sent.status);
    let handed = "";
    for (let i = 0; i < 4 && !handed.includes(WORDS); i++)
      handed = await take();
    check(
      "the old session is handed what she wrote",
      handed.includes(WORDS),
      handed.slice(0, 600),
    );
    await page.waitForTimeout(5000);
    await four("heard", `/agents/${LOGIN}`);

    // Restarted a last time, its old session ends and the new one can't start.
    const renewed = await fetch(
      `${base}/api/v3/users/${encodeURIComponent(LOGIN)}/sessions/${its}/renew`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${seed.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ resume: true }),
      },
    );
    check("the last restart is taken", renewed.ok, renewed.status);
    const last = `/agents/restarted?agent=${LOGIN}&since=${String(Date.now())}`;
    for (let left = 60; left > 0 && refused < 3; left--)
      await page.waitForTimeout(1000);
    await page.waitForTimeout(12_000);
    for (const [name, path, lead] of [
      ["restarted-ended", last, "The restart on studio failed"],
      ["page-ended", `/agents/${LOGIN}`, "Couldn't start: "],
    ] as const) {
      const said = await four(name, path);
      check(
        `${name} says why, and which computer to restart`,
        said.includes(lead) &&
          said.includes("stopped answering on studio") &&
          said.includes(
            "Restart the computer studio, then start the agent again.",
          ) &&
          !/this computer|background service/.test(said),
        said,
      );
      check(
        `${name} offers to start the agent, and calls that no restart`,
        said.includes("Start it again…") && !said.includes("Restart…"),
        said,
      );
    }
  } finally {
    over.abort();
    await answering;
  }
  console.log(`jobs: ${JSON.stringify(jobs)}`);
}
