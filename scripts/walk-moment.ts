// A long conversation opens at a moment (githost#801): marked there with what led there, near enough that the mark
// is on screen, going on both ways; and it offers where the reader left off, only once they've read in it.
// Signed in as mara on the seeded team (scripts/look.ts --walk), whose lead has a long transcript. SEED_TRANSCRIPT=400
// makes it longer than a page holds. Only made-up people and words.
import type { Walk } from "./look.ts";

interface Seen {
  words: string;
  onScreen: boolean;
  /** The last time before the mark, and the first after it. */
  lastBefore: number | null;
  firstAfter: number | null;
  first: number | null;
  last: number | null;
  over: number;
  links: string[];
}
const SEE = `(() => {
  const here = document.getElementById("tx-here");
  const box = here?.getBoundingClientRect();
  const times = [...document.querySelectorAll(".tx-list time")].map((t) => ({
    at: Date.parse(t.dateTime),
    before: here !== null && (t.compareDocumentPosition(here) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  }));
  return {
    words: here?.textContent ?? "",
    onScreen: box !== undefined && box.top >= 0 && box.bottom <= innerHeight,
    lastBefore: times.findLast((t) => t.before)?.at ?? null,
    firstAfter: times.find((t) => !t.before)?.at ?? null,
    first: times[0]?.at ?? null,
    last: times.at(-1)?.at ?? null,
    over: document.documentElement.scrollWidth - innerWidth,
    links: [...document.querySelectorAll(".tx-more-page")].map((p) => (p.textContent ?? "").replace(/\\s+/g, " ").trim()),
  };
})()`;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const at = `${base}/agents/harbor/lead/sessions/${seed.sessions["lead"] ?? ""}`;
  const KEY = `githost:left:${seed.sessions["lead"] ?? ""}`;
  const see = (): Promise<Seen> => page.evaluate<Seen>(SEE);
  await page.goto(at);
  await page.waitForSelector(".tx-list time");
  const start = await see();
  await page.goto(`${at}?latest=1`);
  await page.waitForTimeout(2_000);
  const end = await see();
  check(
    "nobody who hasn't read here is offered a place",
    !/left off/.test([...start.links, ...end.links].join()),
    end.links,
  );
  if (start.first === null || end.last === null) throw new Error("no times");
  const length = end.last - start.first;
  for (const [n, part] of [0.1, 0.5, 0.93].entries()) {
    const moment = Math.round(start.first + length * part);
    await page.goto(
      `${at}?at=${String(moment)}&of=${["status", "message", "left"][n] ?? ""}#tx-here`,
    );
    await page.waitForSelector("#tx-here");
    await page.waitForTimeout(1_500);
    const s = await see();
    console.log(part, JSON.stringify(s));
    check(`${String(part)}: the mark is on screen`, s.onScreen, s);
    check(
      `${String(part)}: before it, what came before`,
      s.lastBefore !== null && s.lastBefore <= moment,
      [s.lastBefore, moment],
    );
    check(
      `${String(part)}: after it, what came at it or after`,
      s.firstAfter !== null && s.firstAfter >= moment,
      [s.firstAfter, moment],
    );
    check(
      `${String(part)}: nothing wider than the screen`,
      s.over <= 0,
      s.over,
    );
    await shot(`moment-${String(n)}`);
  }
  // A link whose moment is before all that's kept, or past the last thing said.
  for (const [name, moment] of [
    ["before", start.first - 3_600_000],
    ["past", end.last + 3_600_000],
  ] as const) {
    await page.goto(`${at}?at=${String(moment)}&of=status#tx-here`);
    await page.waitForSelector("#tx-here");
    await page.waitForTimeout(1_500);
    const s = await see();
    check(`${name}: the mark is on screen, at that end`, s.onScreen, s);
    check(
      `${name}: nothing is on the wrong side of it`,
      (name === "before" ? s.lastBefore : s.firstAfter) === null,
      [s.lastBefore, moment, s.firstAfter],
    );
    await shot(`moment-${name}`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    `${at}?at=${String(Math.round(start.first + length / 2))}&of=status#tx-here`,
  );
  await page.waitForSelector("#tx-here");
  await page.waitForTimeout(1_500);
  check("the landing fits a phone", (await see()).over <= 0);
  await shot("moment-390");
  await page.setViewportSize({ width: 1440, height: 900 });
  // Read up from the end, then leave: the place is kept, and offered on a later visit, at both ends of the newest part.
  await page.goto(`${at}?latest=1`);
  await page.waitForTimeout(2_000);
  await page.mouse.move(600, 400);
  await page.mouse.wheel(0, -6_000);
  await page.waitForTimeout(1_000);
  await page.goto(`${base}/agents`);
  const kept = await page.evaluate<string | null>(
    `localStorage.getItem("${KEY}")`,
  );
  check("the place is kept once they've read in it", kept !== null, kept);
  // As if that was an hour ago.
  await page.evaluate(
    `localStorage.setItem("${KEY}", "${kept?.split(" ")[0] ?? ""} " + (Date.now() - 3600000))`,
  );
  await page.goto(`${at}?latest=1`);
  const offer = page.getByRole("link", { name: /Where you left off/ });
  await offer.last().waitFor();
  check(
    "it's offered where they land and at the top",
    (await offer.count()) === 2,
    (await see()).links,
  );
  await shot("left-offered");
  await page.setViewportSize({ width: 390, height: 844 });
  await offer.last().scrollIntoViewIfNeeded();
  await shot("left-offered-390");
  await page.setViewportSize({ width: 1440, height: 900 });
  await offer.last().click();
  await page.waitForSelector("#tx-here");
  await page.waitForTimeout(1_500);
  const back = await see();
  check(
    "it goes there, and says so",
    back.onScreen && /^You left off here, /.test(back.words),
    back,
  );
  check(
    "on the row they had got to",
    back.firstAfter === Number(kept?.split(" ")[0]),
    [back.firstAfter, kept],
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  check("it fits a phone", (await see()).over <= 0);
  await shot("left-390");
}
