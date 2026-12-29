// An agent that wrote to another by name is woken once that one stops, and reads how (githost#1198), on a served githost
// with every part real but Claude: a teammate that finishes, one its person stops, and a helper of its own that's retired.
// Only made-up people and work.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-asker-hears.ts
import type { Walk } from "./look.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 12;

/** A turn's end is looked at 15 s later, and queues carry the rest. */
const WITHIN_MS = 90_000;

interface Notice {
  readonly unread: boolean;
  readonly actor: { readonly login: string } | null;
  readonly message?: { readonly text: string };
}

export default async function walk({
  page,
  base,
  seed,
  check,
}: Walk): Promise<void> {
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    token = seed.session,
  ): Promise<{ status: number; body: unknown }> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    return {
      status: r.status,
      body: text === "" ? undefined : (JSON.parse(text) as unknown),
    };
  };
  const ok = async (
    method: string,
    path: string,
    body?: unknown,
    token?: string,
  ): Promise<unknown> => {
    const r = await call(method, path, body, token);
    if (r.status >= 300)
      throw new Error(
        `${method} ${path}: ${String(r.status)} ${JSON.stringify(r.body).slice(0, 300)}`,
      );
    return r.body;
  };
  const computer = await playComputer(
    { base, api: call, check },
    "mara",
    "slipway",
    8,
  );
  const { team, start } = computer;
  try {
    await ok("POST", "/user/repos", { name: "slips", auto_init: true });
    const issue = (await ok("POST", "/repos/mara/slips/issues", {
      title: "Which slips are free in June",
    })) as { number: number };
    const make = async (name: string, by?: string): Promise<string> => {
      await ok("POST", "/user/agents", { name }, by);
      await ok("PUT", `/repos/mara/slips/collaborators/mara%2F${name}`, {
        permission: "push",
      });
      return await start(name);
    };
    const lead = await make("slip-lead");
    await ok("PUT", "/users/mara%2Fslip-lead/goal", {
      sentence: "Say which slips are free in June.",
    });
    await hear(team, lead);

    /** `its` takes what waits until the lead's question is among it: a mention comes later than a message. */
    const hears = async (its: string): Promise<boolean> => {
      for (const since = Date.now(); Date.now() - since < WITHIN_MS;) {
        const { delivery } = await tool(team, its, "take_delivery", {
          wait: 10,
        });
        if (typeof delivery !== "object" || delivery === null) continue;
        await tool(team, its, "ack_delivery", {
          id: Reflect.get(delivery, "id") as unknown,
        });
        if (JSON.stringify(delivery).includes("free on your side")) return true;
      }
      return false;
    };
    /** Every word it has had that another stopped. */
    const told = async (from: string): Promise<readonly Notice[]> =>
      (
        (await ok(
          "GET",
          "/user/notices?all=true&per_page=100",
          undefined,
          lead,
        )) as Notice[]
      ).filter(
        (n) =>
          n.actor?.login === `mara/${from}` &&
          n.message?.text.includes("so githost tells you, this once") === true,
      );
    /** The lead writes to `to`, ends its turn and sleeps; `to` hears it, and then `ends`. What the lead is woken with. */
    const round = async (
      to: string,
      its: string,
      by: "comment" | "send",
      ends: () => Promise<unknown>,
    ): Promise<string> => {
      await turn(team, lead, "slip-lead", "working");
      if (by === "comment")
        await tool(team, lead, "comment", {
          repo: "mara/slips",
          number: issue.number,
          markdown: `@mara/${to} which slips are free on your side?`,
        });
      else
        await tool(team, lead, "send", {
          to: `mara/${to}`,
          text: "Which slips are free on your side?",
        });
      await turn(team, lead, "slip-lead", "over");
      await computer.sleep("slip-lead");
      const wakes = (): number =>
        computer.told("slip-lead").filter((k) => k === "wake").length;
      const before = wakes();
      await turn(team, its, to, "working");
      check(`${to}: it hears the question`, await hears(its));
      await tool(team, its, "status", {
        text: `Slips 4 and 9 are free (${to}).`,
      });
      await page.waitForTimeout(3_000);
      check(`${to}: the lead sleeps while it works`, wakes() === before);
      const since = Date.now();
      await ends();
      let got = await told(to);
      while (
        (got.length === 0 || wakes() === before) &&
        Date.now() - since < WITHIN_MS
      ) {
        await page.waitForTimeout(1_500);
        got = await told(to);
      }
      const text = got[0]?.message?.text ?? "";
      check(`${to}: the lead is told, once`, got.length === 1, {
        ms: Date.now() - since,
        text,
      });
      check(
        `${to}: and woken for it`,
        wakes() > before,
        computer.told("slip-lead"),
      );
      await computer.wake("slip-lead");
      await hear(team, lead);
      return text;
    };

    const chart = await make("slip-chart");
    const one = await round("slip-chart", chart, "comment", () =>
      turn(team, chart, "slip-chart", "over"),
    );
    check(
      "a teammate that finished: it says so",
      one.includes(
        "mara/slip-chart has finished its turn, and nothing of its is still running.",
      ),
      one,
    );
    check(
      "and its status isn't quoted, or spoken of",
      !/status|Slips 4/.test(one),
      one,
    );

    const crane = await make("slip-crane");
    const sent = await round("slip-crane", crane, "send", () =>
      turn(team, crane, "slip-crane", "over"),
    );
    check(
      "one that finished, asked by a message: it says so",
      sent.includes(
        "mara/slip-crane has finished its turn, and nothing of its is still running.",
      ),
      sent,
    );

    const dock = await make("slip-dock");
    const two = await round("slip-dock", dock, "send", () =>
      ok("PUT", "/users/mara%2Fslip-dock/suspended", {
        reason: "Enough for today.",
      }),
    );
    check(
      "one its person stopped: it says so",
      two.includes("mara/slip-dock has been stopped."),
      two,
    );

    const helper = await make("slip-helper", lead);
    const three = await round("slip-helper", helper, "send", () =>
      ok("POST", "/users/mara%2Fslip-helper/retire", {}),
    );
    check(
      "a helper that was retired: it says so",
      three.includes("mara/slip-helper has retired."),
      three,
    );
    check(
      "with what it last said",
      three.includes("> Slips 4 and 9 are free (slip-helper)."),
      three,
    );

    await page.waitForTimeout(20_000);
    for (const name of ["slip-chart", "slip-crane", "slip-dock", "slip-helper"])
      check(
        `${name}: nothing more came of it`,
        (await told(name)).length === 1,
      );
  } finally {
    await computer.remove();
  }
}
