// An agent that asked another for something is woken once that one stops, and reads how (githost#1198), on a served githost
// with every part real but Claude. What wakes it: a message, a comment marked as a question, an issue assigned, and any
// word to a helper of its own. One it only named, as in a thank-you, comes with its next turn. And of one it never named,
// though it wrote on the same issue, it hears nothing.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-asker-hears.ts
import type { Walk } from "./look.ts";
import { hear, tool, turn } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

export const minutes = 20;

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
    12,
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
    const wakes = (): number =>
      computer.told("slip-lead").filter((k) => k === "wake").length;
    /** How the lead asks: all but the last two are to wake it once `to` stops. */
    type Asks =
      | "send"
      | "assigns"
      | "marked comment"
      | "comment to its helper"
      | "thanks"
      | "names in an issue";
    const ask = async (to: string, how: Asks): Promise<void> => {
      const words = "which slips are free on your side?";
      if (how === "send")
        await tool(team, lead, "send", { to: `mara/${to}`, text: words });
      else if (how === "assigns" || how === "names in an issue")
        await tool(team, lead, "open_issue", {
          repo: "mara/slips",
          title: `Slips: ${words} (${to})`,
          ...(how === "assigns"
            ? { markdown: "Say it here.", assignees: [`mara/${to}`] }
            : { markdown: `@mara/${to}, say it here.` }),
        });
      else
        await tool(team, lead, "comment", {
          repo: "mara/slips",
          number: issue.number,
          markdown:
            how === "thanks"
              ? `@mara/${to} thank you, now I know what's free on your side.`
              : `@mara/${to} ${words}`,
          ...(how === "marked comment" ? { asks: true } : {}),
        });
    };
    /** The lead asks `to`, ends its turn and sleeps; `to` hears it, says its status, and `ends`. How often it had been woken. */
    const upTo = async (
      to: string,
      its: string,
      how: Asks,
      ends: () => Promise<unknown>,
    ): Promise<number> => {
      await turn(team, lead, "slip-lead", "working");
      await ask(to, how);
      await turn(team, lead, "slip-lead", "over");
      await computer.sleep("slip-lead");
      const before = wakes();
      await turn(team, its, to, "working");
      check(`${to} (${how}): it hears the lead`, await hears(its));
      await tool(team, its, "status", {
        text: `Slips 4 and 9 are free (${to}).`,
      });
      await page.waitForTimeout(3_000);
      check(`${to}: the lead sleeps while it works`, wakes() === before);
      await ends();
      return before;
    };
    /** It's woken once `to` stops. What it's told. */
    const round = async (
      to: string,
      its: string,
      how: Asks,
      ends: () => Promise<unknown>,
    ): Promise<string> => {
      const before = await upTo(to, its, how, ends);
      const since = Date.now();
      let got = await told(to);
      while (
        (got.length === 0 || wakes() === before) &&
        Date.now() - since < WITHIN_MS
      ) {
        await page.waitForTimeout(1_500);
        got = await told(to);
      }
      const text = got[0]?.message?.text ?? "";
      check(`${to} (${how}): the lead is told, once`, got.length === 1, {
        ms: Date.now() - since,
        text,
      });
      check(
        `${to} (${how}): and woken for it`,
        wakes() > before,
        computer.told("slip-lead"),
      );
      await computer.wake("slip-lead");
      await hear(team, lead);
      return text;
    };
    /** It sleeps on once `to` stops, and hears of it when something else wakes it. */
    const waits = async (to: string, its: string, how: Asks): Promise<void> => {
      const before = await upTo(to, its, how, () =>
        turn(team, its, to, "over"),
      );
      // Twice what telling takes where it wakes (18 s).
      await page.waitForTimeout(40_000);
      check(
        `${to} (${how}): the lead isn't woken for it`,
        wakes() === before,
        computer.told("slip-lead"),
      );
      await ok(
        "POST",
        `/repos/mara/slips/issues/${String(issue.number)}/comments`,
        { body: "@mara/slip-lead how far are you?" },
      );
      for (
        const since = Date.now();
        wakes() === before && Date.now() - since < WITHIN_MS;
      )
        await page.waitForTimeout(1_000);
      check(`${to} (${how}): mara's words wake it`, wakes() > before);
      await computer.wake("slip-lead");
      await turn(team, lead, "slip-lead", "working");
      let heard = "";
      for (let i = 0; i < 10; i++) {
        const { delivery } = await tool(team, lead, "take_delivery", {
          wait: 3,
        });
        if (typeof delivery !== "object" || delivery === null) break;
        heard += JSON.stringify(delivery);
        await tool(team, lead, "ack_delivery", {
          id: Reflect.get(delivery, "id") as unknown,
        });
      }
      const times =
        heard.split(`mara/${to} has finished its turn, and nothing`).length - 1;
      check(
        `${to} (${how}): and with them it hears that ${to} finished`,
        times > 0,
        heard.slice(0, 1_500),
      );
      check(`${to} (${how}): told once in all`, (await told(to)).length === 1);
    };

    /** The lead writes on an issue that `to` hears of for another reason, without naming it: it's told nothing of `to`. */
    const bystander = async (
      to: string,
      its: string,
      number: number,
    ): Promise<void> => {
      await turn(team, lead, "slip-lead", "working");
      await tool(team, lead, "comment", {
        repo: "mara/slips",
        number,
        markdown: "For the record: ask which slips are free on your side.",
      });
      await turn(team, lead, "slip-lead", "over");
      await turn(team, its, to, "working");
      check(`${to}: it hears what the lead wrote there`, await hears(its));
      await turn(team, its, to, "over");
      // Twice what telling takes where it's told (18 s).
      await page.waitForTimeout(40_000);
      const got = await told(to);
      check(
        `${to}: the lead never named it, and isn't told`,
        got.length === 0,
        got.map((n) => n.message?.text),
      );
    };
    const opened = async (title: string): Promise<number> =>
      (
        (await ok("POST", "/repos/mara/slips/issues", { title })) as {
          number: number;
        }
      ).number;

    const buoy = await make("slip-buoy");
    const assigned = await opened("Paint the harbor buoys");
    await ok("PATCH", `/repos/mara/slips/issues/${String(assigned)}`, {
      assignees: ["mara/slip-buoy"],
    });
    await hear(team, buoy);
    await bystander("slip-buoy", buoy, assigned);

    const ferry = await make("slip-ferry");
    await hear(team, ferry);
    const shared = await opened("Where the ferry ties up");
    await ok("POST", `/repos/mara/slips/issues/${String(shared)}/comments`, {
      body: "@mara/slip-ferry please read this one.",
    });
    await bystander("slip-ferry", ferry, shared);

    const over = (name: string, its: string) => (): Promise<unknown> =>
      turn(team, its, name, "over");
    const finished = (name: string, text: string): void =>
      check(
        `${name}: it says that it finished`,
        text.includes(
          `mara/${name} has finished its turn, and nothing of its is still running.`,
        ),
        text,
      );

    for (const [name, how] of [
      ["slip-chart", "thanks"],
      ["slip-tern", "names in an issue"],
    ] as const)
      await waits(name, await make(name), how);

    for (const [name, how] of [
      ["slip-crane", "send"],
      ["slip-cove", "marked comment"],
      ["slip-gull", "assigns"],
    ] as const) {
      const its = await make(name);
      const text = await round(name, its, how, over(name, its));
      finished(name, text);
      check(
        `${name}: its status isn't quoted, or spoken of`,
        !/status|Slips 4/.test(text),
        text,
      );
    }

    // Not asleep but idle, its session open: no turn begins for a thank-you there either.
    const wherry = await make("slip-wherry");
    await turn(team, lead, "slip-lead", "working");
    await ask("slip-wherry", "thanks");
    await turn(team, lead, "slip-lead", "over");
    await turn(team, wherry, "slip-wherry", "working");
    check("slip-wherry (thanks): it hears the lead", await hears(wherry));
    await turn(team, wherry, "slip-wherry", "over");
    // What it's handed between turns begins one unless it's marked `send`: the plugin keeps that for the next (tierOf).
    const words: { readonly begins: boolean; readonly said: string }[] = [];
    const takes = async (more: object): Promise<void> => {
      const { delivery } = await tool(team, lead, "take_delivery", more);
      if (typeof delivery !== "object" || delivery === null) return;
      const said = JSON.stringify(delivery);
      words.push({ begins: !said.includes('"reach":"send"'), said });
      await tool(team, lead, "ack_delivery", {
        id: Reflect.get(delivery, "id") as unknown,
      });
    };
    for (const since = Date.now(); Date.now() - since < 45_000;)
      await takes({ wait: 15 });
    check(
      "slip-wherry (thanks): nothing begins a turn of the idle lead",
      words.every((w) => !w.begins),
      words,
    );
    await takes({ turn: true });
    check(
      "slip-wherry (thanks): and by its next turn it has heard, once",
      words.filter((w) =>
        w.said.includes("mara/slip-wherry has finished its turn"),
      ).length === 1,
      words,
    );
    await hear(team, lead);

    // One the lead made: named in a comment, it's as good as asked.
    const skiff = await make("slip-skiff", lead);
    const led = await round(
      "slip-skiff",
      skiff,
      "comment to its helper",
      over("slip-skiff", skiff),
    );
    finished("slip-skiff", led);
    check(
      "slip-skiff: with what it last said",
      led.includes("> Slips 4 and 9 are free (slip-skiff)."),
      led,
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
    for (const name of [
      "slip-chart",
      "slip-tern",
      "slip-crane",
      "slip-cove",
      "slip-gull",
      "slip-skiff",
      "slip-dock",
      "slip-helper",
    ])
      check(
        `${name}: nothing more came of it`,
        (await told(name)).length === 1,
      );
  } finally {
    await computer.remove();
  }
}
