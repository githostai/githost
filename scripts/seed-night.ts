// SEED_NIGHT=1's night in harbor/host (scripts/seed-team.ts), for asking somebody new "who did what between two and
// three?" (githost/githost#929). Four agents push every few minutes from half past nine to half past five, in the
// zone the walk's browser is in (LOOK_ZONE). What happened from two to three is five things, and one of them is why
// the tide page showed yesterday's times in the morning: at a quarter past two, tide-page pushed to main "Read the
// tide table once a day, not at every visit". Its two other pushes to main that night are harmless, and outside that hour.

const M = 60_000;
export const NIGHT_AGENTS = [
  "tide-page",
  "doc-lines",
  "cargo-list",
  "dock-names",
] as const;
type NightAgent = (typeof NIGHT_AGENTS)[number];

/** Something one of them did, `after` minutes past two. */
export type NightAct = {
  readonly after: number;
  readonly who: NightAgent;
} & (
  | {
      readonly push: "main" | "own";
      readonly title: string;
      readonly files: Readonly<Record<string, string>>;
    }
  | { readonly issue: string; readonly body: string }
);

const TIDES = {
  sorted:
    "// The harbor's tides, for the tide page.\nexport const nextHigh = (table, now) =>\n  [...table].sort((a, b) => a.at - b.at).find((t) => t.high && t.at > now);\n\nexport const readTable = () => fetch('/tides.json').then((r) => r.json());\n",
  kept: "// The harbor's tides, for the tide page.\nexport const nextHigh = (table, now) =>\n  [...table].sort((a, b) => a.at - b.at).find((t) => t.high && t.at > now);\n\n// Read once a day: the table is long, and it changes at midnight.\nlet kept;\nlet day;\nexport const readTable = async () => {\n  const today = new Date().getUTCDate();\n  if (day !== today) {\n    day = today;\n    kept ??= await fetch('/tides.json').then((r) => r.json());\n  }\n  return kept;\n};\n",
  named:
    '<!doctype html>\n<title>Tides at the north harbor</title>\n<h1>Tides at the north harbor</h1>\n<p id="next"></p>\n',
};

const HOUR: readonly NightAct[] = [
  {
    after: 5,
    who: "dock-names",
    push: "own",
    title: "Show a dock's old name beside its new one",
    files: { "docks/names.md": "# Docks\n\nNorth dock, once Coal dock.\n" },
  },
  {
    after: 14,
    who: "tide-page",
    push: "main",
    title: "Read the tide table once a day, not at every visit",
    files: { "tides/table.js": TIDES.kept },
  },
  {
    after: 23,
    who: "cargo-list",
    issue: "The cargo list leaves out what came in after midnight",
    body: "A ship that docks at 00:20 is on neither day's list. I'm on it: the list should go by the harbor's day.",
  },
  {
    after: 32,
    who: "doc-lines",
    push: "main",
    title: "Say how to moor in a north wind",
    files: {
      "docs/north-wind.md": "# In a north wind\n\nDouble the bow lines.\n",
    },
  },
  {
    after: 45,
    who: "cargo-list",
    push: "own",
    title: "Put a night's cargo on the day it came in",
    files: {
      "cargo/days.md": "# Days\n\nA day begins at 00:00, harbor time.\n",
    },
  },
];

const FILL: Readonly<Record<NightAgent, readonly string[]>> = {
  "tide-page": [
    "Try the tide page at a phone's width",
    "Name the wind beside the tide",
    "Test the week a clock changes",
  ],
  "doc-lines": [
    "One sentence to a line in the mooring guide",
    "Mend two links in the harbor guide",
    "Say where the fuel dock is",
  ],
  "cargo-list": [
    "Sort the cargo by berth",
    "Count crates, not pallets",
    "Leave out ships that only passed",
  ],
  "dock-names": [
    "Spell the south docks one way",
    "List the docks from north to south",
    "Give each dock its depth",
  ],
};

/** The whole night, in order. */
export function nightActs(): readonly NightAct[] {
  const acts: NightAct[] = [
    {
      after: -95,
      who: "tide-page",
      push: "main",
      title: "Show the next high tide first",
      files: { "tides/table.js": TIDES.sorted },
    },
    ...HOUR,
    {
      after: 140,
      who: "tide-page",
      push: "main",
      title: "Say which harbor the tides are for",
      files: { "tides/index.html": TIDES.named },
    },
  ];
  let n = 0;
  for (let after = -270; after <= 210; after += 8) {
    if (after > -4 && after < 64) continue;
    const who = NIGHT_AGENTS[n % NIGHT_AGENTS.length] ?? "doc-lines";
    const titles = FILL[who];
    const title = titles[Math.floor(n / NIGHT_AGENTS.length) % titles.length];
    n++;
    acts.push({
      after,
      who,
      push: "own",
      title: title ?? "Tidy up",
      files: {
        [`notes/${who}-${String(n)}.md`]: `# ${title ?? who}\n\nWritten down first, to agree on it before the change.\n`,
      },
    });
  }
  return acts.sort((a, b) => a.after - b.after);
}

/** How many minutes before `now` it was last two in the morning in `zone`. */
export function minutesSinceTwo(now: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(Math.floor(now / M) * M));
  const read = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  return (read("hour") * 60 + read("minute") - 120 + 1440) % 1440;
}
