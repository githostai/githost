// Somebody comes back in the morning, on a phone, to a team that worked all night, and nobody tells them what to look
// for (githost/githost#157). It's scripts/newcomer.ts, with two things the made-up team can't have by itself:
//
// - **The page tide-board finished opens,** at an address that's nobody's, from <folder>/site/week.html. It starts with
//   yesterday, as SEED_BREAKFAST=1 in scripts/seed-team.ts has it. Whoever plays tide-board mends it by writing a day
//   into <folder>/site/from: 0 for today.
//   With SEED_BREAKFAST=2 it's boat-pages' instead: a boat's page at its name opens, and the numbered addresses on the
//   docks' cards don't, until whoever plays boat-pages puts them back with a file <folder>/site/numbers.
// - **The agents take what's sent to them,** as githost's plugin does, so an agent reads as listening. What each was
//   sent goes to <folder>/heard.txt, for whoever plays them to answer: `node scripts/play-agent.ts` says how.
//
//   NEWCOMER=<folder> LOOK_PHONE=1 LOOK_ZONE=<where it's between 6 and 12 now> START=/ SEED_MORNING=1 SEED_NIGHT=1 \
//     SEED_BREAKFAST=1 SEED_SPEND_DAYS=26 SEED_TRIALS=0 SEED_TAIL=0 node scripts/look.ts --walk scripts/newcomer-breakfast.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { env } from "./env.ts";
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";
import { listen, type Team } from "./play-agent.ts";

export { minutes } from "./newcomer.ts";

const DAY = 86_400_000;
/** A week of low tides from its first day: hours after midnight, and feet. The third morning is the one that fits. */
const LOWS: readonly (readonly (readonly [number, number])[])[] = [
  [
    [5.2, 1.4],
    [17.9, 0.9],
  ],
  [
    [6.4, 1.1],
    [18.6, 0.6],
  ],
  [
    [7.5, 0.7],
    [19.3, 0.4],
  ],
  [
    [8.4, 0.3],
    [20.1, 0.5],
  ],
  [
    [9.3, -0.2],
    [20.8, 0.7],
  ],
  [
    [10.1, -0.4],
    [21.6, 1.0],
  ],
  [
    [11.0, -0.3],
    [22.4, 1.3],
  ],
  [
    [12.2, 0.1],
    [23.1, 1.5],
  ],
];

/** The page, starting `from` days after today: its table goes by the date, so a day that's shown is always right. */
function week(from: number, zone: string): string {
  const day = (n: number): string =>
    new Intl.DateTimeFormat("en-US", {
      weekday: "long",
      month: "long",
      day: "numeric",
      timeZone: zone,
    }).format(Date.now() + n * DAY);
  const time = (hours: number): string => {
    const at = Math.round(hours * 60);
    const h = Math.floor(at / 60);
    return `${String(h % 12 === 0 ? 12 : h % 12)}:${String(at % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  };
  const rows = Array.from({ length: 7 }, (_, i) => {
    const lows = LOWS[i + from + 1] ?? [];
    return `<li><b>${i === 0 ? `Today, ${day(from)}` : day(i + from)}</b>${lows
      .map(([h, ft]) => {
        const fits = h >= 8 && h <= 12 && ft <= 0.5;
        return `<span${fits ? ' class="fits"' : ""}>${time(h)} · ${ft.toFixed(1)} ft${fits ? " · good for the class" : ""}</span>`;
      })
      .join("")}</li>`;
  }).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Low tides this week</title><style>
body{margin:0;font:17px/1.4 system-ui;background:#eef4f6;color:#123}
h1{margin:0;padding:20px;background:#1f5a73;color:#fff;font-size:24px}
ol{list-style:none;margin:0;padding:12px 16px}
li{background:#fff;border-radius:10px;padding:12px 14px;margin:0 0 10px}
span{display:block;margin-top:4px}.fits{color:#0a5c36;font-weight:600}
</style><h1>Low tides this week</h1><ol>${rows}</ol></html>`;
}

const BOATS = [
  { number: 7, name: "Kittiwake", berth: "A3" },
  { number: 12, name: "Marigold", berth: "B1" },
  { number: 15, name: "Second Wind", berth: "B4" },
];

/** A boat's page, by its name, and by its number too once `numbers` are back. */
function boat(path: string, numbers: boolean): string | undefined {
  const b = BOATS.find(
    ({ name, number }) =>
      path === `/${name.toLowerCase().replaceAll(" ", "-")}` ||
      (numbers && path === `/b/${String(number)}`),
  );
  return b === undefined
    ? undefined
    : `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${b.name}</title><style>body{margin:0;font:17px/1.4 system-ui;background:#eef4f6;color:#123}h1{margin:0;padding:20px;background:#1f5a73;color:#fff;font-size:24px}p{margin:16px 20px}</style>
<h1>${b.name}</h1><p>Berth ${b.berth}. Boat number ${String(b.number)}.</p><p>In the harbor now. Back out with the morning tide.</p></html>`;
}

export default async function breakfast(w: Walk): Promise<void> {
  const folder = resolve(env("NEWCOMER") ?? "newcomer");
  const site = join(folder, "site");
  mkdirSync(site, { recursive: true });
  const from = join(site, "from");
  if (!existsSync(from)) writeFileSync(from, "-1");
  const zone = env("LOOK_ZONE") ?? "America/Chicago";
  await w.context.route("https://tides.harbor.example/**", (r) =>
    r.fulfill({
      contentType: "text/html; charset=utf-8",
      body: week(Number(readFileSync(from, "utf8")), zone),
    }),
  );

  await w.context.route("https://boats.harbor.example/**", (r) => {
    const found = boat(
      new URL(r.request().url()).pathname,
      existsSync(join(site, "numbers")),
    );
    return r.fulfill({
      status: found === undefined ? 404 : 200,
      contentType: "text/html; charset=utf-8",
      body:
        found ??
        `<!doctype html><meta name="viewport" content="width=device-width"><title>Not found</title><h1>Page not found</h1><p>There's no boat at this address.</p>`,
    });
  });

  const runner = w.seed.runner?.token;
  if (runner === undefined) throw new Error("the team has no computer");
  const team: Team = { base: w.base, runner, sessions: w.seed.sessions };
  // Who plays them reads this: the runner's credential is a made-up team's.
  writeFileSync(join(folder, "team.json"), JSON.stringify(team), {
    mode: 0o600,
  });

  let over = false;
  // Not routes-tests, which nobody hears from as the seed leaves it, nor the two that sleep until their Claude usage is
  // back. An agent asleep is woken by what it's sent.
  const deaf = ["routes-tests", "tide-check", "buoy-names"];
  const listening = (w.seed.live ?? []).filter(
    (l) => !deaf.includes(l.agent.split("/").at(-1) ?? ""),
  );
  const all = listening.map((l) =>
    listen(team, folder, l.agent.split("/").at(-1) ?? "", () => over).catch(
      (e: unknown) =>
        console.error(`${l.agent} isn't listening: ${String(e).slice(0, 200)}`),
    ),
  );
  try {
    await newcomer(w);
  } finally {
    over = true;
    await Promise.race([
      Promise.all(all),
      new Promise((done) => setTimeout(done, 5_000)),
    ]);
  }
}
