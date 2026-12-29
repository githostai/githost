// A helper says that its goal is done, and the lead that set it is retired without having heard it (githost#1174): the
// word reaches whoever takes over from the lead, another agent or its person. No model runs: the agents' own calls are
// made here, and the leads never take what they're sent.
//
//   LIVE_NAME=phone GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-heir-hears-live.ts
//
// Everything it makes is named heir-…, and goes at the end.
import type { LiveWalk } from "./live.ts";
import { tool, turn } from "./play-agent.ts";
import { playComputer, type PlayedComputer } from "./play-computer.ts";

export const minutes = 10;

const TAG = `heir-${Date.now().toString(36).slice(-5)}`;
/** How long word of a goal, or of a retirement, may take: queues carry both. */
const WITHIN_MS = 90_000;

interface Notice {
  readonly unread: boolean;
  readonly actor: { readonly login: string } | null;
  readonly message?: { readonly text: string };
  readonly retired_mention?: { readonly login: string } | null;
}

export default async function walk({
  base,
  api,
  step,
  check,
  page,
}: LiveWalk): Promise<void> {
  /** As an agent, or as the person whose account it is. */
  const ask = async (
    token: string | undefined,
    method: string,
    path: string,
    body?: object,
  ): Promise<unknown> => {
    if (token === undefined) {
      const mine = await api(method, path, body);
      if (mine.status >= 300)
        throw new Error(`${method} ${path}: ${String(mine.status)}`);
      return mine.body;
    }
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)}`);
    const text = await r.text();
    return text === "" ? undefined : JSON.parse(text);
  };
  const word = async (
    token: string | undefined,
    from: string,
  ): Promise<Notice | undefined> =>
    ((await ask(token, "GET", "/user/notices?per_page=100")) as Notice[]).find(
      (n) =>
        n.actor?.login === from &&
        n.message?.text.includes("says its goal is done") === true,
    );
  const comes = async (
    token: string | undefined,
    from: string,
  ): Promise<{ readonly notice: Notice | undefined; readonly ms: number }> => {
    const since = Date.now();
    let notice = await word(token, from);
    while (notice === undefined && Date.now() - since < WITHIN_MS) {
      await page.waitForTimeout(2_000);
      notice = await word(token, from);
    }
    return { notice, ms: Date.now() - since };
  };
  const { login: me } = (await ask(undefined, "GET", "/user")) as {
    login: string;
  };
  const live = new Set<string>();
  /** A new agent of whoever's token it is. */
  const make = async (
    by: string | undefined,
    short: string,
  ): Promise<string> => {
    const name = `${TAG}-${short}`;
    await ask(by, "POST", "/user/agents", { name });
    live.add(name);
    return name;
  };
  const retire = async (name: string): Promise<void> => {
    const r = await api("POST", `/users/${me}/${name}/retire`);
    check(`${name} is retired`, r.status < 300, r.status);
    if (r.status < 300) live.delete(name);
  };
  let computer: PlayedComputer | undefined;
  try {
    step("adds a made-up computer");
    computer = await playComputer({ base, api, check }, me, `${TAG}-desk`, 8);
    const { team, start } = computer;
    /** A lead gives a helper of its own a goal, which says it's done; the lead is retired without hearing it. */
    const unheard = async (
      over: string | undefined,
      short: string,
    ): Promise<{ readonly lead: string; readonly helper: string }> => {
      const lead = await make(over, `${short}-lead`);
      const leads = await start(lead);
      const helper = await make(leads, `${short}-helper`);
      await ask(leads, "PUT", `/users/${me}/${helper}/goal`, {
        sentence: "Find out which boat is rented most.",
      });
      const helps = await start(helper, null);
      await tool(team, helps, "goal_done", { evidence: [] });
      await turn(team, helps, helper, "over");
      const { notice, ms } = await comes(leads, `${me}/${helper}`);
      check(
        `${lead} is sent it, and hasn't taken it`,
        notice?.unread === true,
        {
          ms,
          text: notice?.message?.text,
        },
      );
      await retire(lead);
      return { lead, helper };
    };
    const heard = async (
      token: string | undefined,
      who: string,
      { lead, helper }: { readonly lead: string; readonly helper: string },
    ): Promise<void> => {
      const { notice, ms } = await comes(token, `${me}/${helper}`);
      check(`${who} has the helper's word, unread`, notice?.unread === true, {
        ms,
        text: notice?.message?.text,
      });
      check(
        "and it says whom it was for",
        notice?.retired_mention?.login === `${me}/${lead}`,
        notice?.retired_mention,
      );
    };

    step("a lead under another agent is retired before it hears");
    const top = await make(undefined, "top");
    const tops = await start(top);
    const under = await unheard(tops, "a");
    await heard(tops, "the agent over it", under);

    step("a lead of the person's own is retired before it hears");
    const own = await unheard(undefined, "b");
    await heard(undefined, "the person", own);
  } finally {
    step("takes away what was made");
    for (const name of [...live].reverse()) await retire(name);
    await computer?.remove();
  }
}
