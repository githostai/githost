// The page of an agent you asked for something: what you asked, and what came of it, before anything else, in the words
// Home's list has. On the evening of scripts/walk-last-evening.ts, and then once somebody else has given one of them
// another job, and once you've asked another for something newer than its last status. Somebody who didn't ask finds
// what the agent is for and what it's on (githost/githost#1130).
//
// ONLY_AFTER=1 leaves out the seven as they stood, and ONLY_AGAIN=1 all but the one asked again.
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-asked-first.ts
//
// With NEWCOMER=<folder>, START=/agents/harbor/notes-sweep and LOOK_PHONE=1, somebody new gets the window once the pictures are taken
// (scripts/newcomer.ts).
import type { Page } from "playwright-core";
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";
import { CAME, endedWithout } from "../apps/web/src/lib/came-of.ts";
import newcomer from "./newcomer.ts";
import { ASKED, lastEvening, nameOf } from "./walk-last-evening.ts";

const NEWCOMER = process.env["NEWCOMER"] !== undefined;
export const minutes = NEWCOMER ? 110 : 40;
const PHONE = 844;
const SAID = Object.values(CAME).map((c) => c.says);

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  const api = await lastEvening(w);

  const send = async (
    method: string,
    path: string,
    token: string,
    body: unknown,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    check(`${method} ${path}`, r.ok, r.ok ? r.status : text.slice(0, 300));
    return text === "" ? null : JSON.parse(text);
  };
  /** The agent that leads notes-sweep gives it another job, before the first was finished. */
  const replaces = (): Promise<unknown> =>
    send(
      "PUT",
      "/api/v3/users/harbor/notes-sweep/goal",
      seed.agents["harbor/lead"] ?? "",
      { sentence: "Count the life jackets in the shed" },
    );

  /** What Home's list says came of each, by its words. */
  await page.setViewportSize({ width: 390, height: PHONE });
  await page.goto(`${base}/`);
  await page.locator(".yr summary").click();
  const home = (await page.locator(".yr li").allInnerTexts()).map((t) =>
    t.replace(/\s+/g, " "),
  );

  /** An agent's page in the four ways it's looked at: the words given stand on its first screen, in that order. */
  const four = async (
    name: string,
    login: string,
    first: readonly string[],
    of: Page = page,
  ): Promise<string> => {
    let said = "";
    for (const width of [390, 1440])
      for (const colorScheme of ["light", "dark"] as const) {
        await of.setViewportSize({ width, height: PHONE });
        await of.emulateMedia({ colorScheme });
        await of.goto(`${base}/agents/${login}`);
        await of.waitForTimeout(1_200);
        const at = `${name} at ${String(width)}, ${colorScheme}`;
        await shot(`own-${name}-${String(width)}-${colorScheme}`, false, of);
        const tops: number[] = [];
        for (const words of first) {
          const seen = of.locator("main").getByText(words).filter({
            visible: true,
          });
          const box =
            (await seen.count()) === 0
              ? null
              : await seen.first().boundingBox();
          tops.push(box === null ? Infinity : box.y);
        }
        check(
          `what's first is on the first screen, in order: ${at}`,
          tops.every((y, i) => y > 0 && y < PHONE && y >= (tops[i - 1] ?? 0)),
          tops,
        );
        const over = await of.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`it fits: ${at}`, over <= 0, over);
        said = (await of.locator("main").innerText()).replace(/\s+/g, " ");
      }
    console.log(`OWN ${name} | ${said.slice(0, 900)}`);
    return said;
  };

  // ONLY_AFTER=1 leaves the seven as they stood out, for a look at what happened to them since.
  for (const a of ["ONLY_AFTER", "ONLY_AGAIN"].some((k) => k in process.env)
    ? []
    : ASKED) {
    const said = await four(nameOf(a.of), a.of, [a.words]);
    // The words on Home are the ones here: after what was asked, and before who has it.
    const row = home.find((t) => t.includes(a.words.slice(0, 30))) ?? "";
    // Its words, what came of it, whose it is and when: what came of it is what stands before the agent's name.
    // A done one says after that whether it's online, which has a check of its own below.
    const before = row
      .slice(0, row.lastIndexOf(nameOf(a.of)))
      .trim()
      .replace(/ Done .*$/, " Done");
    const says =
      SAID.find((words) =>
        before.toLowerCase().endsWith(words.toLowerCase()),
      ) ?? "";
    check(
      `it says what Home says came of it: ${nameOf(a.of)}`,
      says !== "" && [`${says}.`, `${says} ·`].some((t) => said.includes(t)),
      { row, says },
    );
  }

  const notes = ASKED.find((a) => nameOf(a.of) === "notes-sweep");
  /** The same asked again, of a new agent: her words go along to the box she sends them from. */
  const askedAgain = async (): Promise<void> => {
    for (const [width, colorScheme] of [
      [390, "light"],
      [1440, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: PHONE });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/agents/harbor/notes-sweep`);
      await page.waitForTimeout(1_200);
      await shot(`again-page-${String(width)}-${colorScheme}`);
      await page.getByRole("link", { name: "Ask for this again" }).click();
      await page.locator("#agent-login").fill(`late-boats-${String(width)}`);
      await shot(`again-new-${String(width)}-${colorScheme}`);
      await page.getByRole("button", { name: "Create agent" }).click();
      const box = page.locator("#start-message");
      await box.waitFor();
      await page.waitForTimeout(1_200);
      await shot(`again-start-${String(width)}-${colorScheme}`);
      const kept = await box.inputValue();
      check(
        "her words are in the box, and what the first agent found",
        kept.startsWith(notes?.words ?? "?") &&
          kept.includes("Six boats came back late so far."),
        kept,
      );
      if (width !== 390) continue;
      // Sent, it's hers on Home and first on its own page, as anything she asked for is.
      await page.getByRole("button", { name: /^Start, with/ }).click();
      await page.waitForURL(/sessions\//);
      const sought = (notes?.words ?? "?").slice(0, 30);
      let rows: string[] = [];
      for (let i = 0; i < 15 && !rows.some((r) => r.includes(sought)); i++) {
        await page.waitForTimeout(2_000);
        await page.goto(`${base}/`);
        rows = (await page.locator(".yr li").allTextContents())
          .map((r) => r.replace(/\s+/g, " "))
          .filter((r) => r.includes("late-boats-390"));
      }
      check(
        "asked for again, it's on Home's list by her words",
        rows.some((r) => r.includes(sought)),
        rows,
      );
      await four("again-started", "harbor/late-boats-390", [
        notes?.words ?? "?",
      ]);
      await page.setViewportSize({ width, height: PHONE });
    }
    // The goals it has had, where Home's row leads, and the form that would take the new job away.
    for (const [width, colorScheme] of [
      [390, "light"],
      [390, "dark"],
      [1440, "light"],
      [1440, "dark"],
    ] as const) {
      await page.setViewportSize({ width, height: PHONE });
      await page.emulateMedia({ colorScheme });
      await page.goto(`${base}/agents/harbor/notes-sweep`);
      await page
        .getByRole("link", { name: "What notes-sweep said then" })
        .click();
      await page.locator(".gh-found").waitFor();
      await page.waitForTimeout(800);
      await shot(`again-goals-${String(width)}-${colorScheme}`);
      check(
        "the goals page offers it on the one asked for, and on no other",
        (await page
          .getByRole("link", { name: "Ask for this again" })
          .count()) === 1,
      );
      const whose = (await page.locator(".gh-found").innerText()).replace(
        /\s+/g,
        " ",
      );
      check(
        "it says who gave the agent another job, and which",
        /lead gave notes-sweep another job .*“Count the life jackets in the shed”/.test(
          whose,
        ),
        whose,
      );
      await page.goto(`${base}/agents/harbor/notes-sweep?goal=1`);
      await page.waitForTimeout(800);
      await shot(`again-change-${String(width)}-${colorScheme}`);
      check(
        "changing its goal says whose job that takes away",
        (await page.locator("main").innerText()).includes(
          "gave notes-sweep this job",
        ),
      );
    }
    await page.goto(`${base}/agents/harbor/notes-sweep`);
    check(
      "the agent keeps the job it has",
      (await page.locator("main").innerText()).includes(
        "Count the life jackets in the shed",
      ),
    );
    for (const [name, path] of [
      ["agents-list", "/agents"],
      ["agents-harbor", "/orgs/harbor/agents"],
    ] as const)
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: PHONE });
        await page.goto(`${base}${path}`);
        await page.waitForTimeout(1_200);
        await shot(`${name}-${String(width)}`);
      }
  };
  // ONLY_AGAIN=1: that, and nothing else.
  if (process.env["ONLY_AGAIN"] !== undefined) {
    await replaces();
    await page.waitForTimeout(3_000);
    await askedAgain();
    return;
  }

  // Done says whether visitors can see it, once its own request has answered.
  await page.goto(`${base}/agents/harbor/tide-tables`);
  const online = page.locator(".al-online .oy");
  await online.first().waitFor({ timeout: 20_000 });
  const also = page.locator(".at li");
  check(
    "the other thing asked of the same agent is there, and what came of it",
    /Put our address on the page about finding us Done/.test(
      (await also.allInnerTexts()).join(" ").replace(/\s+/g, " "),
    ),
    await also.allInnerTexts(),
  );
  const saysOnline = (await online.first().innerText()).replace(/\s+/g, " ");
  check("done says whether it's online", /online/.test(saysOnline), saysOnline);

  await four("asked-two-things", "harbor/tide-tables", [
    "Put the opening hours on the boats page: 9 to 6",
    "You also asked it for",
    "Put our address on the page about finding us",
  ]);

  // Asked for something newer than what it last said: the old words are dated by the new request.
  const AGAIN = "Make the boats page load faster on a phone";
  await api("PUT", "/users/harbor/floor-queue/goal", { sentence: AGAIN });
  await page.waitForTimeout(3_000);
  await page.goto(`${base}/`);
  // Home leaves it as they left it: open.
  await page.locator(".yr[open] li").first().waitFor();
  console.log(
    `HOME of the newer | ${(await page.locator(".yr li").allInnerTexts())
      .filter((t) => t.includes(AGAIN))
      .join(" || ")
      .replace(/\s+/g, " ")}`,
  );
  const again = await four("newer-than-its-status", "harbor/floor-queue", [
    AGAIN,
    "You also asked it for",
    "Mend every broken link on the site",
  ]);
  check(
    "it says that it hasn't begun on what was asked just now",
    again.includes(CAME.unbegun.says),
    again.slice(0, 600),
  );
  check(
    "it says it hasn't spoken since, and its words about another job aren't there",
    /hasn't said anything since you asked/.test(again) &&
      !/^.*Status.*Mended 14 of the 31/.test(again),
    again.slice(0, 600),
  );

  // Taken back by whoever asked: said as what they did, not as something gone wrong.
  await send(
    "DELETE",
    "/api/v3/users/harbor/floor-queue/goal",
    seed.token,
    undefined,
  );
  await page.waitForTimeout(3_000);
  await four("taken-back", "harbor/floor-queue", [
    AGAIN,
    endedWithout("taken-away", false, true).says,
  ]);
  // Home, with one that somebody else replaced and one she replaced herself.
  for (const [width, colorScheme] of [
    [390, "light"],
    [1440, "dark"],
  ] as const) {
    await page.setViewportSize({ width, height: PHONE });
    await page.emulateMedia({ colorScheme });
    await page.goto(`${base}/`);
    await page.locator(".yr[open] li").first().waitFor();
    await page.waitForTimeout(1_200);
    await shot(`home-${String(width)}-${colorScheme}`, true);
  }

  // Somebody else in the organization, who asked for none of it.
  await send("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await send("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(
    base,
    String(Reflect.get(Object(link), "url")),
    "ines",
    "ines",
  );
  await send("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "member",
  });
  const browser = page.context().browser();
  if (browser === null) throw new Error("no browser");
  const hers = await browser.newContext();
  await hers.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);
  const herPage = await hers.newPage();
  herPage.setDefaultTimeout(60_000);
  const colleague = await four(
    "colleague",
    "harbor/notes-sweep",
    ["notes-sweep"],
    herPage,
  );
  check(
    "whoever didn't ask isn't told that they did",
    !/You asked/.test(colleague),
    colleague.slice(0, 600),
  );
  await replaces();
  await page.waitForTimeout(3_000);
  const replaced = await four("replaced", "harbor/notes-sweep", [
    notes?.words ?? "",
    endedWithout("replaced", false).says,
  ]);
  check(
    "it says who gave it the other",
    /lead gave it the other job .*Count the life jackets/.test(replaced) &&
      /While it was on what you asked for, it said/.test(replaced) &&
      !/Working on Count/.test(replaced),
    replaced.slice(0, 600),
  );
  await askedAgain();
  // And whoever didn't ask reads of the job it has now.
  const after = await four(
    "colleague-after",
    "harbor/notes-sweep",
    ["Count the life jackets in the shed"],
    herPage,
  );
  check(
    "a colleague isn't left with the job it had",
    !after.includes(notes?.words ?? "?"),
    after.slice(0, 600),
  );
  await hers.close();
  if (NEWCOMER) {
    await page.setViewportSize({ width: 390, height: PHONE });
    await page.emulateMedia({ colorScheme: "light" });
    await newcomer(w);
  }
}
