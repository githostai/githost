// Above Merge, somebody sees which words are gone from a page their agent changed, and which are new (githost#1095).
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-gone-and-new.ts
import type { Walk } from "./look.ts";
import { sessionToken, tool, type Team } from "./play-agent.ts";

export const minutes = 15;
const AGENT = "tide-tables";
const REPO = "harbor/host";
const LOST = "Children under 12 wear a life jacket and go with an adult.";
const RULES = [
  "Bring the boat back by six.",
  LOST,
  "Dogs are welcome.",
  "We keep a deposit of $50.",
];
const BOATS = [
  "Heron",
  "Tern",
  "Plover",
  "Curlew",
  "Gannet",
  "Puffin",
  "Avocet",
  "Dunlin",
  "Petrel",
  "Osprey",
];
/** Three sentences a boat, each of which a right change edits. */
const boats = (day: number, ask: string, dog: string): readonly string[] =>
  BOATS.flatMap((b, i) => [
    `The ${b} costs $${String(day + i)} for a day on the water.`,
    `Ask for the ${b} ${ask} the day before.`,
    `The ${b} seats ${String(i + 2)} people${dog}.`,
  ]);
const DEPOSIT = "We keep a deposit of $50.";
const rows = (many: number, day: number): string =>
  Array.from(
    { length: many },
    (_, i) => `boat ${String(i + 1)},${String(day + i)}.00`,
  ).join("\n");

/** Rooms, each with its own price: one of the new ones has lost its last digit (githost#1108). */
const ROOMS =
  "Heron Swan Robin Wren Finch Lark Swift Owl Dove Kite Crane Stork Plover Teal Merlin Jay Rook Martin Linnet".split(
    " ",
  );
const room = (name: string, price: number): string =>
  `<!doctype html><title>The ${name} room</title>\n<h1>The ${name} room</h1>\n<p>A night in the ${name} room is $${String(price)}.</p>\n<p>Breakfast is from seven to ten.</p>\n`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(60_000);
  const team: Team = {
    base,
    runner: seed.runner?.token ?? "",
    sessions: seed.sessions,
  };
  const token = await sessionToken(team, AGENT);
  const propose = async (
    branch: string,
    title: string,
    body: string,
    edits: readonly unknown[],
  ): Promise<string> => {
    await tool(team, token, "commit_files", {
      repo: REPO,
      branch,
      from: "main",
      message: title,
      edits,
    });
    const made = await tool(team, token, "open_pull_request", {
      repo: REPO,
      head: branch,
      base: "main",
      title,
      body,
      reviewers: ["mara"],
    });
    return `${base}/${REPO}/pull/${String(made["number"])}`;
  };
  const words = page.locator(".words");
  await page.goto(
    await propose("agents/hire", "The boat hire's pages", "The first pages.", [
      {
        path: "hire/rates.html",
        base: null,
        // Every rule on one line of the file, as a real agent wrote them.
        content: `<!doctype html><title>Rates</title><h1>Rates</h1><p>${RULES.join(" ")}</p>\n`,
      },
      {
        path: "hire/index.html",
        base: null,
        content:
          "<!doctype html><title>Boat hire</title><h1>Boat hire</h1><p>Open 9 to 6.</p>\n",
      },
      {
        path: "hire/prices.csv",
        base: null,
        content: `boat,day\n${rows(20, 80)}\n`,
      },
    ]),
  );
  await page.locator(".btn-merge").waitFor();
  check("pages that are only new say nothing", (await words.count()) === 0);
  await page.locator(".btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();

  const rates = {
    path: "hire/rates.html",
    content: `<!doctype html><title>Rates</title>\n<h1>Rates</h1>\n<ul>\n${RULES.filter(
      (r) => r !== LOST,
    )
      .map((r) => `  <li>${r}</li>\n`)
      .join("")}</ul>\n`,
  };
  const hours = {
    path: "hire/index.html",
    replace: [{ old: "</p>", new: "</p><p>From November, 10 to 4.</p>" }],
  };
  const prices = {
    path: "hire/prices.csv",
    content: `boat,day\n${rows(20, 60)}\n`,
  };
  // Every rule put another way, but for one that's lost.
  const LONG = [
    "Bring the boat back to the pier by six in the evening.",
    "Dogs are welcome on every one of our boats.",
    "Pay for the day at the till before you leave.",
    "Tie the boat up at both ends when you stop for lunch.",
    "Fuel is included in the price of the day.",
    "Take your litter home with you when you go.",
    "Ask at the hut if the wind gets up.",
    "The harbor's speed limit is four knots.",
    "Fishing is allowed outside the harbor wall.",
    "Keep the radio on channel nine while you're out.",
    "Wash the deck with fresh water when you're back.",
    "Nobody under 18 may take the wheel alone.",
  ];
  const RETOLD = [
    "Back at the pier by six in the evening, please.",
    "We welcome dogs on every one of our boats.",
    "Before you leave, pay for the day at the till.",
    "When you stop for lunch, tie up the boat at both ends.",
    "The price of the day has fuel included.",
    "When you go, take your litter home.",
    "If the wind gets up, ask at the hut.",
    "Four knots is the harbor's speed limit.",
    "Outside the harbor wall, fishing is allowed.",
    "While you're out, the radio stays on channel nine.",
    "Once back, use fresh water to wash the deck.",
  ];
  const guide = (says: readonly string[]): string =>
    `<!doctype html><title>Guide</title><h1>Guide</h1>${says.map((s) => `<p>${s}</p>`).join("")}\n`;
  await page.goto(
    await propose("agents/guide", "The guide", "The guide.", [
      { path: "hire/guide.html", base: null, content: guide(LONG) },
      {
        path: "hire/boats.html",
        base: null,
        content: guide([
          ...boats(70, "by phone", ""),
          "Children may not take a boat out alone.",
          DEPOSIT,
        ]),
      },
    ]),
  );
  await page.locator(".btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();
  const views: readonly (readonly [string, string, (t: string) => boolean])[] =
    [
      [
        "lost",
        await propose(
          "agents/rates",
          "The rates page is easier to read on a phone",
          "You can now read the rates on a phone. Every price and rule is still there, in your words.",
          [rates],
        ),
        (t) => t.includes(LOST) && t.includes("Gone") && !t.includes("New "),
      ],
      [
        "right",
        await propose(
          "agents/winter",
          "Winter hours on the front page",
          "You can now see the winter hours on the front page.",
          [hours],
        ),
        (t) =>
          t.includes("Every sentence that was in the file is still in it.") &&
          t.includes("From November, 10 to 4."),
      ],
      [
        "several",
        await propose(
          "agents/all",
          "Rates, hours and the new prices",
          "You can now see the winter hours and the new prices.",
          [rates, hours, prices],
        ),
        (t) =>
          t.includes(LOST) &&
          t.includes("prices.csv 20 lines changed, none new") &&
          t.includes("index.html every sentence still there, 1 new") &&
          !t.includes("From November"),
      ],
    ];
  const retold = await propose(
    "agents/guide-again",
    "The guide in fewer words",
    "You can now read the guide faster. Every rule is still there.",
    [{ path: "hire/guide.html", content: guide(RETOLD) }],
  );
  // Thirty changes that were asked for, and among them a "not" and a whole rule that weren't (githost#1103).
  const winter = await propose(
    "agents/boats",
    "Winter prices for all ten boats",
    "You can now see the winter prices. Every rule is still there.",
    [
      {
        path: "hire/boats.html",
        content: guide([
          ...boats(55, "on this page", " and a dog"),
          "Children may take a boat out alone.",
        ]),
      },
    ],
  );
  // Seven pages put into lists with one new line each, one of which lost a rule too, and an eighth that changed least and
  // lost another (githost#1108).
  const PLACES = ["pier", "hut", "slipway", "cafe", "shop", "beach", "harbor"];
  const about = (place: string): readonly string[] => [
    `The ${place} opens at nine.`,
    `Ask at the ${place} for a map.`,
    `Dogs are welcome at the ${place}.`,
  ];
  await page.goto(
    await propose(
      "agents/places",
      "The places' pages",
      "The pages.",
      PLACES.map((p) => ({
        path: `places/${p}.html`,
        base: null,
        content: guide(about(p)),
      })),
    ),
  );
  await page.locator(".btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();
  const many = await propose(
    "agents/lists",
    "Every page is easier to read on a phone",
    "You can now read every page on a phone. Every rule is still there.",
    [
      ...PLACES.map((p) => ({
        path: `places/${p}.html`,
        content: `<!doctype html><title>Guide</title>\n<h1>Guide</h1>\n<ul>\n${[
          ...about(p).filter((x) => x !== "Dogs are welcome at the hut."),
          "Call us before five.",
        ]
          .map((x) => `  <li>${x}</li>\n`)
          .join("")}</ul>\n`,
      })),
      {
        path: "hire/rates.html",
        replace: [{ old: `${LOST} `, new: "" }],
      },
    ],
  );
  await page.goto(
    await propose(
      "agents/rooms",
      "The rooms",
      "A page for each room.",
      ROOMS.map((r, i) => ({
        path: `rooms/${r.toLowerCase()}.html`,
        base: null,
        content: room(r, 60 + 3 * i),
      })),
    ),
  );
  await page.locator(".btn-merge").click();
  await page.locator(".merge-box.merged").waitFor();
  const dearer = ROOMS.map((r, i) => ({
    path: `rooms/${r.toLowerCase()}.html`,
    content: room(r, r === "Lark" ? 8 : 65 + 3 * i),
  }));
  const priced = await propose(
    "agents/prices",
    "Every room is $5 more",
    "Every room is now $5 more a night.",
    dearer,
  );
  const evenly = await propose(
    "agents/prices-alike",
    "Every room is $4 more",
    "Every room is now $4 more a night.",
    ROOMS.map((r, i) => ({
      path: `rooms/${r.toLowerCase()}.html`,
      content: room(r, 64 + 3 * i),
    })),
  );
  const pricedAndLost = await propose(
    "agents/prices-and-rates",
    "Every room is $5 more, and the rates page is shorter",
    "Every room is now $5 more a night.",
    [
      ...dearer,
      { path: "hire/rates.html", replace: [{ old: `${LOST} `, new: "" }] },
    ],
  );
  const listed = (t: string): boolean =>
    t.includes("Numbers changed on 19 pages") &&
    t.includes("Lark $75 $8 −$67") &&
    t.includes("Linnet $114 $119 +$5") &&
    t.includes("18 went up by $5, Lark down by $67.");
  for (const [name, at, right] of [
    ...views,
    ["prices", priced, listed] as const,
    [
      "prices-alike",
      evenly,
      (t: string) =>
        t.includes("All 19 went up by $4.") && t.includes("Lark $75 $79 +$4"),
    ] as const,
    [
      "prices-and-lost",
      pricedAndLost,
      (t: string) => listed(t) && t.indexOf(LOST) > t.indexOf("Linnet"),
    ] as const,
    [
      "many",
      many,
      (t: string) =>
        t.includes(`rates.html Gone ${LOST}`) &&
        t.includes("hut.html 1 sentence gone, 1 new") &&
        t.includes(
          "beach.html and 5 more pages: every sentence still there, 1 new",
        ) &&
        !t.includes("not compared"),
    ] as const,
    [
      "marked",
      winter,
      (t: string) =>
        t.includes("In all: 1 sentence gone, 31 changed, none new.") &&
        /may\s*\(was:\s*not\s*\)\s*take a boat/.test(t) &&
        t.indexOf("Children may") > t.indexOf("The Osprey costs") &&
        t.indexOf(DEPOSIT) > t.indexOf("Children may"),
    ] as const,
    [
      "rewritten",
      retold,
      (t: string) =>
        t.includes("Mostly rewritten: 9 of its 13 sentences are gone") &&
        // Nothing is behind a press: what was only put another way would look lost, and what was lost would be missed.
        !/\d more/.test(t) &&
        RETOLD.slice(3).every((s) => t.includes(s)) &&
        LONG.slice(3).every((s) => t.includes(s)) &&
        t.includes(`${LONG.at(-1) ?? ""} In all:`),
    ] as const,
  ])
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        const as = `${name}-${String(width)}-${colorScheme}`;
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.goto(at);
        const says = (await words.innerText()).replace(/\s+/g, " ");
        check(`${as}: says what's gone and new`, right(says), says);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${as}: the page fits`, over <= 0, over);
        await page.evaluate(
          `document.querySelector(".words").scrollIntoView({ block: "start" })`,
        );
        await shot(as);
        if (name === "many") {
          await page.locator(".words-short > summary").last().click();
          await page.locator(".words-short .same > summary").click();
          const opened = (await words.innerText()).replace(/\s+/g, " ");
          check(
            `${as}: those that changed alike are named, with what's new on each`,
            opened.includes("The same on 5 more pages") &&
              opened.includes("harbor.html") &&
              opened.includes("Call us before five."),
            opened,
          );
        }
        if (!["many", "marked", "rewritten"].includes(name)) continue;
        await page.evaluate(
          `document.querySelector(".words").scrollIntoView({ block: "end" })`,
        );
        await shot(`${as}-end`);
      }
}
