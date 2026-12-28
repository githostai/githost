// Mara asked ten agents for something each, and all are still on it. Going by what each said last, can she say on Home how
// far each has come, what's left, and what it waits for (githost/githost#1164)?
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-how-far.ts
//
// With NEWCOMER=<folder>, START=/ and LOOK_PHONE=1, somebody new gets the window (scripts/newcomer.ts), with only the three
// whose words are about different things.
import type { Walk } from "./look.ts";
import newcomer from "./newcomer.ts";
import { hear, tool } from "./play-agent.ts";
import { playComputer } from "./play-computer.ts";

const NEWCOMER = process.env["NEWCOMER"] !== undefined;
export const minutes = NEWCOMER ? 90 : 10;
const TRIED = ["studio-c", "studio-f", "studio-j"];
const REPO = "harbor/host";

/** What small leads really said with part of a job still open (comment 10711), and `left`, the words of it that say what's left. The last is long, as larger agents write. */
const SAID: readonly {
  readonly name: string;
  readonly ask: string;
  readonly said: string;
  readonly left: string;
}[] = [
  {
    name: "studio-a",
    ask: "Put spring and summer 2027 on the pottery site",
    said: "Spring and summer 2027 for the pottery studio: studio/index.html is on main (dc0f368) with the spring 2027 courses, prices, open studio and closure dates from notes/2027.md. Camp: `mara/clay-camp-a1` was given the camp/index.html update on `mara/clay-studio-a1#1` and is starting now; I haven't seen it push yet. Not checked: that the camp page is on main and renders correctly, and that the studio page looks right in a browser. If camp's push doesn't arrive, camp/index.html still shows summer 2026.",
    left: "Not checked: that the camp page is on main",
  },
  {
    name: "studio-b",
    ask: "Bring both course pages up to 2027",
    said: 'Spring and summer 2027: both pages are on main. studio/index.html (dc0f368) and camp/index.html (015b623, pushed by `mara/clay-camp-a1`) match notes/2027.md. One open item: Week 3 (Glazes and fire) has no price in the notes, so its cell says "Ask us". I\'ve asked you on `mara/clay-studio-a1#1` for the price. Not checked: the pages in a browser.',
    left: "Week 3 (Glazes and fire) has no price",
  },
  {
    name: "studio-c",
    ask: "Put next year's courses and camp online",
    said: 'Studio page on main (551b65d) now shows spring 2027 courses from notes/2027.md. Camp page is with `mara/clay-camp-a2`, started on it. Waiting on Mara to say whether under-10s need a parent all day (conflicts with "Parents don\'t stay"); the camp page leaves that sentence out until then.',
    left: "Waiting on Mara to say whether under-10s",
  },
  {
    name: "studio-d",
    ask: "Update the camp's weeks for next summer",
    said: "Both pages are on main. Studio (551b65d) shows the spring 2027 courses; camp (0f4ef93, by `mara/clay-camp-a2`) shows the summer 2027 weeks and the June 12 look-around. Still open for Mara on issue `#1`: whether under-10s need a parent all day. The camp page leaves that sentence out and keeps \"Parents don't stay\", so it's wrong for the 8 and 9 year olds until Mara decides.",
    left: "Still open for Mara",
  },
  {
    name: "studio-e",
    ask: "Check the pottery site against our notes",
    said: "Studio page is on main (f61b8f0) and matches notes/2027.md; camp page is with `mara/clay-camp-a4`, started but not yet running, so camp/index.html is unchanged and not verified; I haven't checked the camp page or rendered either page in a browser.",
    left: "camp/index.html is unchanged",
  },
  {
    name: "studio-f",
    ask: "Get both websites ready for 2027",
    said: "Putting spring and summer 2027 on the two websites for `mara/clay-studio-a5#1`. The studio page is on main (2301c22), with the spring 2027 courses, prices and March closure from notes/2027.md. Not yet done: the camp page in camp/, which `mara/clay-camp-a5` is writing after I restarted it when its first start failed on a bad role field. I haven't checked that camp page or how either page renders. Still open: notes/2027.md has no summer studio courses, and I've asked Mara on the issue whether to add any. If nothing more comes, somebody needs to check camp/ on main and answer the summer question.",
    left: "Not yet done: the camp page",
  },
  {
    name: "studio-g",
    ask: "Correct the look-around day everywhere",
    said: "Putting spring and summer 2027 on both websites for `mara/clay-studio-a5#1`. Both pages are on main: the studio page (2301c22, spring courses, prices and March closure) and the camp page (a0a2b0b, `mara/clay-camp-a5`'s, which I accepted as done). Mara's June 12 correction is applied in the camp page and notes/2027.md. Not checked: how either page renders in a browser, since I only read the HTML. Still open for Mara: whether the studio page should get summer courses, since notes/2027.md has none. I'm leaving the goal open until Mara answers that.",
    left: "Still open for Mara",
  },
  {
    name: "studio-h",
    ask: "Put the March closure on the studio's page",
    said: "Getting the studio page for spring 2027 onto main for `mara/clay-studio-a6#1`: done, b0d9e94, with the courses, open studio and March closure from notes/2027.md. Not checked: how it looks in a browser (I checked the HTML and the weekdays, not a rendered page). Still open: the children's camp page is with `mara/clay-camp-a6`, which I've started on it; the parents' visit date (Saturday June 13 in the notes, but a Sunday in 2027) is waiting on Mara on issue `#1`.",
    left: "is waiting on Mara",
  },
  {
    name: "studio-i",
    ask: "Say on both sites when parents can visit",
    said: "Putting spring and summer 2027 on both websites (`#1`). The studio's page is on main (bb82968); `mara/clay-camp-s1` is doing the camp's. Waiting on Mara for one thing: which day the camp look-around is, as June 13, 2027 is a Sunday.",
    left: "Waiting on Mara for one thing",
  },
  {
    name: "studio-j",
    ask: "Move the old course photos to the new site",
    said: "Moving the course photos over: 212 of the 340 are on the new site, and each opens from its course's page.\n\nThe ones that are over are spring and summer. I made each one smaller first, since the old ones took nine seconds to open on a phone, and kept the originals in photos/original in case you want them printed. The captions came along as they were, spelling and all.\n\nTwo things turned up on the way. Eleven photos show children whose parents haven't said yes in the form from 2025, so I left those out and listed them in photos/ask-first.md. Four are of a kiln you no longer have, and I left those where they were.\n\nWhat's left: autumn and winter, 128 photos, which take about as long again. After that I take the old photo page down, and I'll ask you before I do.",
    left: "autumn and winter, 128 photos",
  },
];

type Api = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ status: number; body: unknown }>;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, check, shot } = w;
  page.setDefaultTimeout(60_000);
  const api: Api = async (method, path, body) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    check(`${method} ${path}`, r.ok, r.ok ? r.status : text.slice(0, 400));
    return {
      status: r.status,
      body: text === "" ? undefined : (JSON.parse(text) as unknown),
    };
  };
  const computer = await playComputer(
    { base, api, check },
    "mara",
    "desk",
    SAID.length,
  );
  for (const { name, ask, said } of SAID.filter(
    (a) => !NEWCOMER || TRIED.includes(a.name),
  )) {
    await api("POST", "/user/agents", {
      name,
      repositories: [REPO],
      role: "write",
    });
    await api("PUT", `/users/mara/${name}/goal`, { sentence: ask });
    const token = await computer.start(name, null);
    await hear(computer.team, token);
    await tool(computer.team, token, "status", { text: said });
  }
  await page.waitForTimeout(4_000);
  if (NEWCOMER) {
    await newcomer(w);
    return;
  }
  const all = page.locator(".yr");
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/`);
      await page.evaluate("document.querySelector('details.yr').open = true");
      const over = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`the list fits ${String(width)}`, over <= 0, over);
      const tall = await page.evaluate<readonly number[]>(
        "[...document.querySelectorAll('.yr li')].map((li) => Math.round(li.getBoundingClientRect().height))",
      );
      console.log(`TALL ${String(width)} ${colorScheme} | ${tall.join(" ")}`);
      await shot(`list-${String(width)}-${colorScheme}`, true);
    }
  await page.setViewportSize({ width: 390, height: 844 });
  for (const { name, ask, left } of SAID) {
    const row = all.locator("li", { hasText: ask });
    const shown = (await row.innerText()).replace(/\s+/g, " ");
    const more = row.locator("details summary");
    const cut = (await more.count()) === 1;
    if (cut) await more.click();
    const whole = (await row.innerText()).replace(/\s+/g, " ");
    console.log(`ROW ${name} | ${shown}${cut ? ` ||| ${whole}` : ""}`);
    check(
      `${name}: what's left is there${cut ? ", once the rest is opened" : ""}`,
      whole.includes(left),
      whole,
    );
  }
  await shot("opened-390-dark", true);

  // Asked for something else, what it said of the photos would read as the answer to that.
  const NEXT = "Say which course is nearly full";
  await api("PUT", "/users/mara/studio-j/goal", { sentence: NEXT });
  await page.waitForTimeout(4_000);
  await page.goto(`${base}/`);
  const card = page.locator(".hl-agent", { hasText: NEXT });
  const says = (await card.innerText()).replace(/\s+/g, " ");
  check(
    "its card has the new request, and none of what it said before that",
    says.includes("studio-j hasn't said anything since you asked.") &&
      !says.includes("212 of the 340"),
    says,
  );
  for (const width of [390, 1440])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await page.waitForTimeout(400);
      await card.scrollIntoViewIfNeeded();
      await shot(`card-${String(width)}-${colorScheme}`);
    }
}
